import { ManagedStdioProcess } from '@/core/process/ManagedStdioProcess';

/** Bounds what a command may print: a few lines, or a profile picture (at most 2 MB, base64). */
const OUTPUT_LIMIT_BYTES = 4 * 1024 * 1024;

export interface CommandResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs a command to its end, or until `timeoutMs`; never rejects. */
export async function runHermesCommand(options: {
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly input?: string;
}): Promise<CommandResult> {
  const child = new ManagedStdioProcess({
    args: options.args,
    command: options.command,
    cwd: options.cwd,
    env: options.env,
    stderrBufferLimit: OUTPUT_LIMIT_BYTES,
  });
  const stdout: Buffer[] = [];
  let stdoutBytes = 0;
  let timer: number | undefined;
  try {
    const ok = await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (value: boolean) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        resolve(value);
      };
      child.onError(() => finish(false));
      child.onClose(({ code, error }) => finish(code === 0 && !error));
      timer = window.setTimeout(() => finish(false), options.timeoutMs);
      child.start();
      child.stdin.end(options.input);
      child.stdout.on('data', (chunk: Buffer | string) => {
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        stdoutBytes += bytes.length;
        if (stdoutBytes <= OUTPUT_LIMIT_BYTES) stdout.push(bytes);
      });
    });
    return { ok, stdout: Buffer.concat(stdout).toString('utf8'), stderr: child.getStderrSnapshot() };
  } catch (error) {
    return { ok: false, stdout: '', stderr: error instanceof Error ? error.message : String(error) };
  } finally {
    window.clearTimeout(timer);
    await child.shutdown();
  }
}

/** Hermes' own last line of output says what went wrong; fall back to a plain sentence. */
export function describeFailure(result: CommandResult, fallback: string): string {
  const lines = `${result.stderr}\n${result.stdout}`.split('\n').map(line => line.trim()).filter(Boolean);
  const last = lines.at(-1);
  return last ? `${fallback} ${last}` : fallback;
}
