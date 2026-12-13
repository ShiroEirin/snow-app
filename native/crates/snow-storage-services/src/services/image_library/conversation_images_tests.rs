use super::*;
use crate::services::image_library::{
    delete_conversation_images, delete_conversations_with_images,
};
use serde_json::json;
use std::{cell::RefCell, path::PathBuf};

struct Temp(PathBuf);

impl Temp {
    fn new() -> Self {
        let dir =
            std::env::temp_dir().join(format!("snow-conversation-images-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }

    fn db_path(&self) -> PathBuf {
        self.0.join("snowapp.db")
    }

    fn file(&self, path: &str) -> PathBuf {
        let file = self.0.join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, b"test").unwrap();
        file
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn fixture(db: Connection) -> Connection {
    db.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
    database::create_schema(&db).unwrap();
    db.execute_batch(
        "INSERT INTO chat_conversations(id,conversation_id) VALUES ('a','owner'),('b','other');",
    )
    .unwrap();
    db
}

fn image(db: &Connection, name: &str, source: &str, owner: Option<&str>) -> String {
    let file_name = format!("img-{name}.png");
    let path = format!("image/2026-12-12/{file_name}");
    db.execute(
        "INSERT INTO image_library(id,relative_path,file_name,size_bytes,source_kind,conversation_id)
         VALUES (?1,?2,?3,4,?4,?5)",
        params![name, path, file_name, source, owner],
    ).unwrap();
    path
}

fn task(db: &Connection, owner: &str, result: Value) {
    let id = uuid::Uuid::new_v4().to_string();
    db.execute(
        "INSERT INTO image_generation_batches(conversation_id,batch_id) VALUES (?1,?2)",
        params![owner, id],
    )
    .unwrap();
    db.execute("INSERT INTO image_generation_tasks(task_id,conversation_id,batch_id,status,result_json,owner_instance)
                VALUES (?1,?2,?1,'completed',?3,'test')",params![id,owner,result.to_string()]).unwrap();
}

fn generated(db: &Connection, owner: &str, name: &str) -> String {
    let path = image(db, name, "mcp_imagegen", None);
    task(
        db,
        owner,
        json!({"conversationId":owner,"status":"completed","content":[
            {"type":"image","path":path},{"type":"image","path":path}
        ]}),
    );
    path
}

fn message(db: &Connection, owner: &str, role: &str, content: &str, raw: &str, blocks: Value) {
    db.execute("INSERT INTO chat_messages(id,message_id,conversation_id,role,content,raw_json,content_blocks_json)
                VALUES (?1,?1,?2,?3,?4,?5,?6)",
        params![uuid::Uuid::new_v4().to_string(),owner,role,content,raw,blocks.to_string()]).unwrap();
}

fn count(db: &Connection, table: &str) -> i64 {
    db.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
        row.get(0)
    })
    .unwrap()
}

fn link_snapshot(db: &Connection, id: &str) {
    db.execute_batch("INSERT OR IGNORE INTO image_workflow_snapshots VALUES ('s','{}',2);")
        .unwrap();
    db.execute("INSERT INTO image_workflow_links SELECT id,relative_path,'s' FROM image_library WHERE id=?1",[id]).unwrap();
}

#[test]
fn message_claims_backfills_and_unknown_legacy_images_are_not_ownership() {
    let dir = Temp::new();
    let db = fixture(Connection::open_in_memory().unwrap());
    let legacy = image(&db, "legacy", "", None);
    let backfilled = image(&db, "backfill", "mcp_imagegen", Some("owner"));
    let imported = image(&db, "import", "imported", Some("owner"));
    let foreign = image(&db, "foreign", "mcp_imagegen", Some("other"));
    let native = image(&db, "native", "native_imagegen", Some("owner"));
    let snapshot = json!([{"type":"snow_native_tool_snapshot","activities":[{"kind":"image_generation","status":"completed","outputs":[{"type":"image","path":native}]}]}]);
    let claim =
        json!({"status":"completed","content":[{"type":"image","path":backfilled}]}).to_string();
    message(&db, "owner", "user", &claim, &claim, snapshot.clone());
    message(
        &db,
        "owner",
        "tool",
        &format!("@@image:{legacy}@@"),
        &claim,
        json!([]),
    );
    task(
        &db,
        "owner",
        json!({"prompt":backfilled,"content":[{"type":"text","path":backfilled},
        {"type":"image","path":legacy},{"type":"image","path":imported},{"type":"image","path":foreign}]}),
    );
    task(
        &db,
        "owner",
        json!({"conversationId":"other","content":[{"type":"image","path":backfilled}]}),
    );
    let ids = ["owner".to_owned()];
    assert!(collect_deletable(&db, &dir.db_path(), &ids)
        .unwrap()
        .is_empty());
    message(&db, "owner", "assistant", "", "{}", snapshot);
    let plan = collect_deletable(&db, &dir.db_path(), &ids).unwrap();
    assert_eq!(plan.len(), 1);
    assert_eq!(plan[0].path, native);
}

#[test]
fn shared_tags_nested_json_native_blocks_and_standalone_tasks_veto_deletion() {
    let dir = Temp::new();
    let db = fixture(Connection::open_in_memory().unwrap());
    let tag = generated(&db, "owner", "tag");
    let nested = generated(&db, "owner", "nested");
    let native = generated(&db, "owner", "snapshot");
    let reused = generated(&db, "owner", "reused");
    let separate = generated(&db, "owner", "standalone");
    let scheduled = generated(&db, "owner", "scheduled");
    db.execute(
        "INSERT INTO scheduled_tasks(id,prompt,created_at,updated_at) VALUES ('job',?1,'','')",
        [scheduled],
    )
    .unwrap();
    let exclusive = generated(&db, "owner", "exclusive");
    let raw = json!([{"result":json!({"content":[{"path":nested}]}).to_string()}]).to_string();
    message(
        &db,
        "other",
        "tool",
        &format!("@@media:{tag}@@"),
        &raw,
        json!([{"outputs":[{"path":native}]}]),
    );
    task(
        &db,
        "other",
        json!({"content":[{"type":"image","path":reused}]}),
    );
    task(&db, "", json!({"reference":separate.replace('/',"\\")}));
    let plan = collect_deletable(&db, &dir.db_path(), &["owner".into()]).unwrap();
    assert_eq!(plan.len(), 1);
    assert_eq!(plan[0].path, exclusive);
    // 批选仍不能删除独立任务引用或两份互相矛盾的生成结果。
    let batch = collect_deletable(&db, &dir.db_path(), &["owner".into(), "other".into()]).unwrap();
    assert_eq!(batch.len(), 4);
}

#[test]
fn deleting_a_real_fork_never_removes_the_original_output() {
    let dir = Temp::new();
    let path = dir.db_path();
    let db = fixture(Connection::open(&path).unwrap());
    let original = generated(&db, "owner", "original");
    let file = dir.file(&original);
    message(
        &db,
        "owner",
        "tool",
        &format!("@@image:{original}@@"),
        "{}",
        json!([]),
    );
    let fork = chat_conversations::fork_conversation(&path, "owner", "")
        .unwrap()
        .conversation_id;
    assert_eq!(
        count_conversation_images(&path, std::slice::from_ref(&fork)).unwrap(),
        0
    );
    assert_eq!(
        count_conversation_images(&path, &["owner".into()]).unwrap(),
        0
    );
    let own = dir.file(&generated(&db, &fork, "fork"));
    link_snapshot(&db, "original");
    link_snapshot(&db, "fork");
    let ids = [fork];
    assert_eq!(count_conversation_images(&path, &ids).unwrap(), 1);
    delete_conversations_with_images(&path, &ids, false, None).unwrap();
    assert!(file.is_file() && !own.exists());
    assert_eq!(count(&db, "image_library"), 1);
    assert_eq!(count(&db, "image_workflow_links"), 1);
    assert_eq!(count(&db, "image_workflow_snapshots"), 1);
    assert_eq!(
        count_conversation_images(&path, &["owner".into()]).unwrap(),
        1
    );
}

#[test]
fn references_added_after_preview_in_live_or_archived_chats_are_protected() {
    let dir = Temp::new();
    let path = dir.db_path();
    let db = fixture(Connection::open(&path).unwrap());
    let live = generated(&db, "owner", "live");
    let cold = generated(&db, "owner", "archived");
    let files = [dir.file(&live), dir.file(&cold)];
    let ids = ["owner".into()];
    assert_eq!(count_conversation_images(&path, &ids).unwrap(), 2);
    message(
        &db,
        "other",
        "user",
        &format!("@@image:{live}@@"),
        "{}",
        json!([]),
    );
    let archive = Connection::open(paths::archive_database_file_path(&dir.0)).unwrap();
    crate::services::archive::create_archive_schema(&archive).unwrap();
    archive
        .execute(
            "INSERT INTO chat_conversations(id,conversation_id) VALUES ('c','archived')",
            [],
        )
        .unwrap();
    message(&archive, "archived", "user", &cold, "{}", json!([]));
    delete_conversations_with_images(&path, &ids, false, None).unwrap();
    assert_eq!(count(&db, "image_library"), 2);
    assert!(files.iter().all(|file| file.is_file()));
}

#[test]
fn batch_removes_only_exclusive_outputs_and_reports_files_after_commit() {
    let dir = Temp::new();
    let path = dir.db_path();
    let db = fixture(Connection::open(&path).unwrap());
    let img = generated(&db, "owner", "unique");
    let file = dir.file(&img);
    let old = image(&db, "old", "mcp_imagegen", Some("owner"));
    let kept = dir.file(&old);
    message(&db, "owner", "user", &old, "{}", json!([]));
    message(&db, "other", "assistant", &img, "{}", json!([]));
    link_snapshot(&db, "unique");
    let ids = ["owner".into(), "other".into(), "owner".into()];
    assert_eq!(count_conversation_images(&path, &ids).unwrap(), 1);
    assert_eq!(delete_conversation_images(&path, &ids).unwrap(), 0);
    assert!(file.exists());
    let events = RefCell::new(Vec::new());
    let sink = |phase: &str, done: usize, total: usize| {
        if phase == "images" {
            events.borrow_mut().push((
                done,
                total,
                count(&db, "chat_conversations"),
                file.exists(),
            ));
        }
    };
    delete_conversations_with_images(&path, &ids, false, Some(&sink)).unwrap();
    assert_eq!(events.into_inner(), vec![(0, 1, 0, true), (1, 1, 0, false)]);
    assert!(kept.is_file());
    assert_eq!(count(&db, "image_library"), 1);
    assert_eq!(count(&db, "image_generation_tasks"), 0);
    assert_eq!(count(&db, "image_workflow_links"), 0);
    assert_eq!(count(&db, "image_workflow_snapshots"), 0);
}

#[test]
fn conversation_delete_and_deferred_commit_failures_preserve_files_and_snapshots() {
    let dir = Temp::new();
    let path = dir.db_path();
    let db = fixture(Connection::open(&path).unwrap());
    let file = dir.file(&generated(&db, "owner", "rollback"));
    link_snapshot(&db, "rollback");
    let ids = ["owner".into()];
    for (fail, expected) in [
        (
            "CREATE TRIGGER stop BEFORE DELETE ON chat_conversations
             BEGIN SELECT RAISE(ABORT, 'stop-deleting-owner'); END;",
            "stop-deleting-owner",
        ),
        // 索引 DELETE 及其触发器已执行，直到 COMMIT 才报错。
        (
            "DROP TRIGGER stop;
             CREATE TABLE pin (id TEXT REFERENCES chat_conversations(conversation_id)
                 DEFERRABLE INITIALLY DEFERRED);
             INSERT INTO pin VALUES ('owner');",
            "FOREIGN KEY constraint failed",
        ),
    ] {
        db.execute_batch(fail).unwrap();
        assert_eq!(count_conversation_images(&path, &ids).unwrap(), 1);
        let err = delete_conversations_with_images(&path, &ids, false, None).unwrap_err();
        assert!(err.reason.contains(expected), "{}", err.reason);
        assert_eq!(fs::read(&file).unwrap(), b"test");
        assert_eq!(count(&db, "chat_conversations"), 2);
        assert_eq!(count(&db, "deleted_conversations"), 0);
        for table in [
            "image_generation_tasks",
            "image_library",
            "image_workflow_links",
            "image_workflow_snapshots",
        ] {
            assert_eq!(count(&db, table), 1, "{table}");
        }
    }
}
