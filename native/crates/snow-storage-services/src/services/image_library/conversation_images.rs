//! 仅在删除所属会话时清理生成图。消息引用只能阻止删除，不能把图片转给分支。
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

use napi::{Error, Result};
use regex::bytes::{RegexSet, RegexSetBuilder};
use rusqlite::{params, types::ValueRef, Connection, OpenFlags, OptionalExtension};
use serde_json::Value;
use snow_storage::chat_conversations::{self, ConversationDeleteProgressSink};

use super::super::{library_file_path, migration, snapshot};
use crate::{database, paths};

#[cfg(test)]
#[path = "conversation_images_tests.rs"]
mod tests;

struct Candidate {
    id: String,
    owner: String,
    path: String,
    file_name: String,
    size: i64,
}

// 同一路径被不同来源声明时宁留勿删。只读顶层实际输出，绝不从提示词、
// 参考图、文本块或嵌套的工具返回字符串推导所有权。
type Outputs = HashMap<String, Option<(String, &'static str)>>;

fn add_outputs(outputs: &mut Outputs, owner: &str, source: &'static str, blocks: &Value) {
    for block in blocks.as_array().into_iter().flatten() {
        if block["type"] != "image" {
            continue;
        }
        let Some(path) = block["path"].as_str() else {
            continue;
        };
        let evidence = Some((owner.to_owned(), source));
        let entry = outputs
            .entry(path.to_owned())
            .or_insert_with(|| evidence.clone());
        if *entry != evidence {
            *entry = None;
        }
    }
}

fn generated_outputs(db: &Connection, targets: &HashSet<&str>) -> rusqlite::Result<Outputs> {
    let mut outputs = Outputs::new();
    let mut tasks = db.prepare(
        "SELECT task_id, result_json FROM image_generation_tasks
          WHERE conversation_id = ?1 AND status = 'completed'",
    )?;
    let mut native = db.prepare(
        "SELECT content_blocks_json FROM chat_messages
          WHERE conversation_id = ?1 AND role = 'assistant'
            AND instr(content_blocks_json, 'snow_native_tool_snapshot') > 0",
    )?;
    for &owner in targets {
        let mut rows = tasks.query([owner])?;
        while let Some(row) = rows.next()? {
            let task_id: String = row.get(0)?;
            let Ok(result) = serde_json::from_str::<Value>(&row.get::<_, String>(1)?) else {
                continue;
            };
            if result
                .get("isError")
                .is_some_and(|v| v.as_bool() != Some(false))
                || result
                    .get("status")
                    .is_some_and(|v| v.as_str() != Some("completed"))
                || result
                    .get("conversationId")
                    .is_some_and(|v| v.as_str() != Some(owner))
                || result
                    .get("taskId")
                    .is_some_and(|v| v.as_str() != Some(task_id.as_str()))
            {
                continue;
            }
            add_outputs(&mut outputs, owner, "mcp_imagegen", &result["content"]);
        }

        // 原生生图不走 MCP 任务表：只认完成态的原生输出快照，且必须由
        // native_imagegen 索引明确记录相同 owner；普通 assistant 文本不算。
        let mut rows = native.query([owner])?;
        while let Some(row) = rows.next()? {
            let Ok(blocks) = serde_json::from_str::<Vec<Value>>(&row.get::<_, String>(0)?) else {
                continue;
            };
            for block in blocks {
                if block["type"] != "snow_native_tool_snapshot" {
                    continue;
                }
                for activity in block["activities"].as_array().into_iter().flatten() {
                    if activity["kind"] == "image_generation" && activity["status"] == "completed" {
                        add_outputs(&mut outputs, owner, "native_imagegen", &activity["outputs"]);
                    }
                }
            }
        }
    }
    Ok(outputs)
}

// 按生成文件名保守匹配：相对路径、绝对路径、标签、反斜杠、嵌套/残缺 JSON
// 和原生快照均能拦截；每个库只扫描一遍，不按候选数重复全表 LIKE。
const MESSAGES: &str = "SELECT conversation_id, content, raw_json, content_blocks_json,
    tool_calls_json, tool_corrections_json, thinking, thinking_blocks_json FROM chat_messages";

fn mark_references(
    db: &Connection,
    sql: &str,
    excluded: &HashSet<&str>,
    names: &RegexSet,
    shared: &mut HashSet<usize>,
) -> rusqlite::Result<()> {
    let mut stmt = db.prepare(sql)?;
    let columns = stmt.column_count();
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        if excluded.contains(row.get::<_, String>(0)?.as_str()) {
            continue;
        }
        for i in 1..columns {
            if let ValueRef::Text(bytes) | ValueRef::Blob(bytes) = row.get_ref(i)? {
                // 绝大部分字段不会命中，避免为每条历史消息的每个字段分配匹配集合。
                if names.is_match(bytes) {
                    shared.extend(names.matches(bytes).iter());
                }
            }
        }
        if shared.len() == names.len() {
            break;
        }
    }
    Ok(())
}

/// 计数与实际删除走同一份计划。仅用户明确选中的会话可以贡献候选；
/// 不因删除还会级联子代理而扩大图库删除范围。
fn collect_deletable(
    db: &Connection,
    database_path: &Path,
    ids: &[String],
) -> rusqlite::Result<Vec<Candidate>> {
    let targets: HashSet<&str> = ids
        .iter()
        .map(String::as_str)
        .filter(|id| !id.trim().is_empty())
        .collect();
    let mut candidates = Vec::new();
    // 异步 MCP 结果入库时可能尚未回填 conversation_id；任务行本身提供归属。
    // 反过来，旧图仅有回填的 conversation_id 不是生成证据。
    let mut index = db.prepare(
        "SELECT id, file_name, size_bytes FROM image_library
          WHERE relative_path = ?1 AND media_kind = 'image' AND source_kind = ?2
            AND (conversation_id = ?3 OR (?2 = 'mcp_imagegen' AND COALESCE(conversation_id, '') = ''))
            AND EXISTS (SELECT 1 FROM chat_conversations WHERE conversation_id = ?3)",
    )?;
    for (path, evidence) in generated_outputs(db, &targets)? {
        let Some((owner, source)) = evidence else {
            continue;
        };
        let record = index
            .query_row(params![path, source, owner], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            })
            .optional()?;
        let Some((id, file_name, size)) = record else {
            continue;
        };
        // 只接受生成器使用的 image/日期/文件名；不对上传、穿越或别名路径做物理操作。
        let Some((date, leaf)) = path.strip_prefix("image/").and_then(|s| s.split_once('/')) else {
            continue;
        };
        if date.len() != 10
            || chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").is_err()
            || leaf != file_name
            || !leaf
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            || !matches!(leaf.rsplit_once('.'), Some((stem, "png" | "jpg" | "jpeg" | "webp" | "gif" | "svg")) if !stem.is_empty())
        {
            continue;
        }
        candidates.push(Candidate {
            id,
            owner,
            path,
            file_name,
            size,
        });
    }
    if candidates.is_empty() {
        return Ok(candidates);
    }
    let names = RegexSetBuilder::new(candidates.iter().map(|c| regex::escape(&c.file_name)))
        .case_insensitive(true)
        .unicode(false)
        .build()
        .map_err(|_| rusqlite::Error::InvalidQuery)?;
    let mut shared = HashSet::new();
    mark_references(db, MESSAGES, &targets, &names, &mut shared)?;
    // 无会话的独立生图、定时任务也可能复用图片，不可 JOIN 会话表过滤掉它们。
    mark_references(
        db,
        "SELECT conversation_id, result_json FROM image_generation_tasks",
        &targets,
        &names,
        &mut shared,
    )?;
    mark_references(
        db,
        "SELECT '', prompt, pre_script, workflow_json, workflow_run_json FROM scheduled_tasks",
        &HashSet::new(),
        &names,
        &mut shared,
    )?;

    // 归档/还原也要持有运行库写锁。只读打开已有冷库，不创建或初始化它；
    // 无法确认是否存在引用时返回错误，不按无引用处理。
    let dir = database_path
        .parent()
        .ok_or(rusqlite::Error::InvalidPath(database_path.into()))?;
    let archive_path = paths::archive_database_file_path(dir);
    if archive_path
        .try_exists()
        .map_err(|_| rusqlite::Error::InvalidPath(archive_path.clone()))?
    {
        let archive = Connection::open_with_flags(archive_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        mark_references(&archive, MESSAGES, &HashSet::new(), &names, &mut shared)?;
    }
    Ok(candidates
        .into_iter()
        .enumerate()
        .filter_map(|(i, c)| (!shared.contains(&i)).then_some(c))
        .collect())
}

pub fn count_conversation_images(database_path: &Path, ids: &[String]) -> Result<i64> {
    database::open_connection(database_path)
        .and_then(|mut db| {
            let tx = db.transaction()?;
            collect_deletable(&tx, database_path, ids).map(|images| images.len() as i64)
        })
        .map_err(|e| {
            database::database_error(database_path, "count exclusive conversation images", e)
        })
}

// 不跟随文件或日期目录的链接，不删除已经被替换为不同大小的文件。
fn remove_file(root: &Path, image: &Candidate) -> std::io::Result<()> {
    let path = library_file_path(root, &image.path);
    let meta = fs::symlink_metadata(&path)?;
    if !meta.is_file() || meta.len() != image.size as u64 || path.canonicalize()? != path {
        return Err(std::io::Error::from(std::io::ErrorKind::InvalidData));
    }
    fs::remove_file(path)
}

/// 调用方持有图库迁移锁。数据库阶段失败（包括 COMMIT 失败）不得触及文件和缓存。
pub(super) fn delete(
    database_path: &Path,
    ids: &[String],
    delete_memories: bool,
    progress: Option<ConversationDeleteProgressSink<'_>>,
) -> Result<()> {
    let root = migration::configured_root(database_path)?;
    let mut removed = Vec::new();
    chat_conversations::delete_conversations_with_staged_cleanup(
        database_path,
        ids,
        delete_memories,
        progress,
        |tx| {
            collect_deletable(tx, database_path, ids).map_err(|e| {
                database::database_error(database_path, "prepare conversation images", e)
            })
        },
        |tx, candidates| {
            for image in candidates {
                // 同一写事务内校验真实删除及索引身份，正常 DELETE 触发 workflow 快照回收。
                let changed = tx.execute(
                    "DELETE FROM image_library WHERE id = ?1 AND relative_path = ?2
                       AND NOT EXISTS (SELECT 1 FROM chat_conversations WHERE conversation_id = ?3)",
                    params![image.id, image.path, image.owner],
                ).map_err(|e| database::database_error(database_path, "delete conversation image", e))?;
                if changed != 1 {
                    return Err(Error::from_reason(
                        "Conversation image deletion was not applied",
                    ));
                }
                removed.push(image);
            }
            Ok(())
        },
    )?;
    let report = |done| {
        if let Some(sink) = progress {
            sink("images", done, removed.len());
        }
    };
    report(0);
    if !removed.is_empty() {
        if let Ok(mut db) = database::open_connection(database_path) {
            snapshot::cleanup_cache(&mut db, database_path);
        }
        // 提交后失败仅遗留孤儿文件，不能误报会话删除失败，也不能回退到另一图库根目录。
        let root = root.canonicalize().ok();
        for (i, image) in removed.iter().enumerate() {
            if root
                .as_deref()
                .is_none_or(|dir| remove_file(dir, image).is_err())
            {
                eprintln!(
                    "[image-library] conversation image file cleanup skipped: {}",
                    image.id
                );
            }
            report(i + 1);
        }
    }
    Ok(())
}
