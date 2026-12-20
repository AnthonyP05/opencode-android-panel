export type AndroidErrorCode =
  | "ADB_NOT_FOUND"
  | "EMULATOR_NOT_FOUND"
  | "AVDMANAGER_NOT_FOUND"
  | "DEVICE_NOT_FOUND"
  | "DEVICE_NOT_ATTACHED"
  | "DEVICE_IN_USE"
  | "DEVICE_UNAUTHORIZED"
  | "DEVICE_OFFLINE"
  | "DEVICE_BUSY"
  | "DEVICE_PROTECTED"
  | "DEVICE_BLOCKED"
  | "AGENT_ACCESS_REVOKED"
  | "AVD_NOT_FOUND"
  | "AVD_NOT_RUNNING"
  | "AVD_ALREADY_RUNNING"
  | "BOOT_TIMEOUT"
  | "BOOT_CANCELLED"
  | "BOOT_FAILED"
  | "SNAPSHOT_STALE"
  | "SNAPSHOT_FAILED"
  | "TEXT_INPUT_UNSUPPORTED"
  | "APK_NOT_FOUND"
  | "APK_OUTSIDE_WORKSPACE"
  | "APK_TOO_LARGE_FOR_BRIDGE"
  | "INSTALL_FAILED"
  | "WIRELESS_FAILED"
  | "STREAM_BLOCKED_SECURE_OR_SCREEN_OFF"
  | "BRIDGE_OFFLINE"
  | "BRIDGE_UNAUTHORIZED"
  | "INVALID_ARGUMENT"
  | "CONFIRMATION_REQUIRED"
  | "OPERATION_CANCELLED"
  | "OPERATION_TIMEOUT"
  | "COMMAND_FAILED";

export class AndroidPanelError extends Error {
  readonly code: AndroidErrorCode;
  readonly mayHaveExecuted: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    code: AndroidErrorCode,
    message: string,
    opts?: { mayHaveExecuted?: boolean; details?: Record<string, unknown>; cause?: unknown },
  ) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "AndroidPanelError";
    this.code = code;
    this.mayHaveExecuted = opts?.mayHaveExecuted === true;
    this.details = opts?.details;
  }

  toJSON(): {
    code: AndroidErrorCode;
    message: string;
    mayHaveExecuted: boolean;
    details?: Record<string, unknown>;
  } {
    return {
      code: this.code,
      message: this.message,
      mayHaveExecuted: this.mayHaveExecuted,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export function isAndroidPanelError(err: unknown): err is AndroidPanelError {
  return err instanceof AndroidPanelError;
}

export function toAndroidPanelError(
  err: unknown,
  fallbackCode: AndroidErrorCode = "COMMAND_FAILED",
): AndroidPanelError {
  if (err instanceof AndroidPanelError) return err;
  if (err instanceof Error) {
    return new AndroidPanelError(fallbackCode, err.message, { cause: err });
  }
  return new AndroidPanelError(fallbackCode, String(err));
}
