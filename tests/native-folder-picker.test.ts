import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  NativeFolderPickers,
  nativeFolderPickerScript,
} from "../packages/daisy/src/app/native-folder-picker.ts";

function child() {
  const value = new EventEmitter() as any;
  value.stdout = new EventEmitter();
  value.stderr = new EventEmitter();
  value.kill = () => {};
  return value;
}

test("native folder picker returns the selected absolute path and supports cancellation", () => {
  const process = child();
  const pickers = new NativeFolderPickers((() => process) as any, "win32");
  const started = pickers.start("Choose a folder");
  assert.equal(started.status, "running");
  process.stdout.emit("data", Buffer.from("C:\\Vscode\\daisy"));
  process.emit("close", 0);
  assert.deepEqual(pickers.get(started.id), {
    id: started.id,
    status: "complete",
    path: "C:\\Vscode\\daisy",
  });

  const second = child();
  const next = new NativeFolderPickers((() => second) as any, "win32");
  const cancelled = next.start("Choose a folder");
  second.emit("close", 2);
  assert.equal(next.get(cancelled.id)?.status, "cancelled");
  next.close();
});

test("native folder picker refuses unsupported platforms and encodes dialog text", () => {
  const pickers = new NativeFolderPickers((() => child()) as any, "linux");
  assert.throws(() => pickers.start("Choose"), /unsupported/);
  const script = nativeFolderPickerScript("'; unsafe text");
  assert.ok(script.includes("FromBase64String"));
  assert.ok(!script.includes("'; unsafe text"));
});
