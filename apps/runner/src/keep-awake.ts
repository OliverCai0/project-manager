import { type ChildProcess, spawn } from "node:child_process";

/**
 * Keep the Mac from idle-sleeping only while a run is in progress (macOS `caffeinate -i`).
 * Returns a release function. No-op on other platforms or when PM_KEEP_AWAKE=false.
 * Note: this prevents *idle* sleep; closing the lid still sleeps unless on power with an external display.
 */
export function keepAwake(): () => void {
  if (process.platform !== "darwin" || process.env.PM_KEEP_AWAKE === "false") return () => {};
  let child: ChildProcess | undefined;
  try {
    child = spawn("caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" });
    child.on("error", () => {});
  } catch {
    return () => {};
  }
  return () => {
    if (child && !child.killed) child.kill();
  };
}
