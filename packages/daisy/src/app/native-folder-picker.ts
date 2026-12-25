import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { id } from "../store/index.ts";

export interface NativeFolderPick {
  id: string;
  status: "queued" | "running" | "complete" | "cancelled" | "error";
  path?: string;
  error?: string;
}

type Child = EventEmitter & {
  stdout?: EventEmitter | null;
  stderr?: EventEmitter | null;
  kill: () => void;
};

export function nativeFolderPickerScript(description: string) {
  const encoded = Buffer.from(description, "utf8").toString("base64");
  return `
    Add-Type -AssemblyName System.Windows.Forms
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
    $dialog.Description = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encoded}'))
    $dialog.ShowNewFolderButton = $false
    if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
      [Console]::Out.Write($dialog.SelectedPath)
      exit 0
    }
    exit 2
  `;
}

export class NativeFolderPickers {
  private entries = new Map<
    string,
    NativeFolderPick & { child?: Child; timer?: ReturnType<typeof setTimeout> }
  >();
  constructor(
    private launch: typeof spawn = spawn,
    private platform = process.platform,
  ) {}
  start(description: string) {
    if (this.platform !== "win32") throw Error("unsupported");
    const entry: NativeFolderPick & {
      child?: Child;
      timer?: ReturnType<typeof setTimeout>;
    } = {
      id: id(),
      status: "running",
    };
    this.entries.set(entry.id, entry);
    try {
      const child = this.launch(
        "powershell.exe",
        [
          "-NoProfile",
          "-STA",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          nativeFolderPickerScript(description),
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        },
      ) as Child;
      entry.child = child;
      let output = "";
      let errors = "";
      child.stdout?.on("data", (chunk) => {
        output = (output + String(chunk)).slice(-4096);
      });
      child.stderr?.on("data", (chunk) => {
        errors = (errors + String(chunk)).slice(-500);
      });
      child.on("error", () =>
        this.finish(entry, "error", undefined, "picker_failed"),
      );
      child.on("close", (code) => {
        if (entry.status !== "running") return;
        const selected = output.trim();
        if (code === 0 && selected) this.finish(entry, "complete", selected);
        else if (code === 2) this.finish(entry, "cancelled");
        else this.finish(entry, "error", undefined, errors || "picker_failed");
      });
      entry.timer = setTimeout(() => {
        child.kill();
        this.finish(entry, "error", undefined, "picker_timeout");
      }, 300_000);
      (entry.timer as any)?.unref?.();
    } catch {
      this.finish(entry, "error", undefined, "picker_failed");
    }
    return this.view(entry);
  }
  private finish(
    entry: NativeFolderPick & {
      child?: Child;
      timer?: ReturnType<typeof setTimeout>;
    },
    status: NativeFolderPick["status"],
    path?: string,
    error?: string,
  ) {
    if (entry.timer) clearTimeout(entry.timer);
    entry.status = status;
    if (path) entry.path = path;
    if (error) entry.error = error;
  }
  get(pickId: string) {
    const entry = this.entries.get(pickId);
    return entry ? this.view(entry) : undefined;
  }
  close() {
    for (const entry of this.entries.values()) {
      entry.child?.kill();
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.entries.clear();
  }
  private view(entry: NativeFolderPick): NativeFolderPick {
    return {
      id: entry.id,
      status: entry.status,
      ...(entry.path ? { path: entry.path } : {}),
      ...(entry.error ? { error: entry.error } : {}),
    };
  }
}
