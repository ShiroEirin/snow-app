// node --test src/main/ssh/remoteWorkspaceCommand.test.mjs
// 运行真实分发与流式限额逻辑，只在测试模块内注入离线 SFTP。
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { transformSync } from "esbuild";

const require = createRequire(import.meta.url);
function load(file, mocks, extra = "") {
  const url = new URL(file, import.meta.url);
  const { code } = transformSync(readFileSync(url, "utf8") + extra, {
    loader: "ts",
    format: "cjs",
    define: { "import.meta.url": JSON.stringify(url.href) },
  });
  const mod = { exports: {} };
  const resolve = (id) =>
    id.startsWith("node:") ? require(id) : (mocks[id] ?? {});
  new Function("module", "exports", "require", code)(mod, mod.exports, resolve);
  return mod.exports;
}

const ssh = load("./sshManager.ts", {}, "\nexport { sessions };");
const { dispatchRemoteWorkspaceCommand } = load("./remoteWorkspaceCommand.ts", {
  "./sshManager": ssh,
  "./remoteShellPath": load("./remoteShellPath.ts", {}),
  "./sshConnectionManager": {
    getSshWorkspaceProfileId: () => "offline",
    sshConnectionManager: {
      retain: () => ({ sessionId: "offline", profileId: "offline" }),
      release() {},
    },
  },
});

async function read(name, size, open) {
  const sftp = {
    readdir: (_, cb) => cb(new Error("not a directory")),
    stat: (_, cb) =>
      size === null ? cb(new Error("stat failed")) : cb(null, { size }),
    createReadStream: open,
  };
  ssh.sessions.set("offline", { sftp });
  try {
    return JSON.parse(
      await dispatchRemoteWorkspaceCommand({
        operation: "filesystem-read",
        argsJson: JSON.stringify({ filePath: `ssh://test@offline/${name}` }),
      }),
    );
  } finally {
    ssh.sessions.delete("offline");
  }
}

for (const [name, size, limitMiB] of [
  ["scan.PNG", null, 20],
  ["missing-stat.pdf", null, 200],
  ["growing.docx", 1, 200],
]) {
  test(`${name}: stop SFTP on the first byte over ${limitMiB} MiB`, async () => {
    const stream = new EventEmitter();
    let destroyed = false;
    let reachedLimit = false;
    stream.destroy = () => {
      destroyed = true;
    };
    stream.read = () => {
      // 复用同一块内存，失败时也不拼接大缓冲区。
      const chunk = Buffer.alloc(1024 * 1024);
      for (let i = 0; i < limitMiB; i++) stream.emit("data", chunk);
      reachedLimit = !destroyed;
      stream.emit("data", Buffer.alloc(1));
      if (!destroyed) stream.emit("error", new Error("missing read limit"));
    };
    const result = await read(name, size, () => stream);
    assert.equal(reachedLimit, true);
    assert.equal(destroyed, true);
    assert.equal(result.success, false);
    assert.equal(result.error.code, "SSH_FILE_TOO_LARGE");
  });
}

test("oversized Office metadata rejects before opening the stream", async () => {
  await assert.rejects(
    read("large.xlsx", 200 * 1024 * 1024 + 1, () => assert.fail()),
    /Office document is too large/,
  );
});

test("small image and Office reads preserve the original payload", async () => {
  const open = () => {
    const stream = new EventEmitter();
    stream.read = () => {
      stream.emit("data", Buffer.from("abc"));
      stream.emit("end");
    };
    return stream;
  };
  assert.deepEqual(await read("x.jpg", 3, open), {
    content: "@@image:data:image/jpeg;base64,YWJj@@",
    mediaType: "image/jpeg",
    isImage: true,
  });
  assert.deepEqual(await read("x.pdf", null, open), {
    binaryDocument: { name: "x.pdf", dataBase64: "YWJj" },
  });
});
