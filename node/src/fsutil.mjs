// Filesystem helpers that surface errors the way Python does:
// FileNotFoundError/NotADirectoryError messages are part of the CLI's
// stderr contract, and invalid UTF-8 is a ValueError there.
import fs from "node:fs";
import {
  PyFileNotFoundError,
  PyNotADirectoryError,
  PyValueError,
  pyRepr,
} from "./py.mjs";

const ERRNO = {
  ENOENT: [2, "No such file or directory"],
  ENOTDIR: [20, "Not a directory"],
  EISDIR: [21, "Is a directory"],
  EACCES: [13, "Permission denied"],
  EPERM: [1, "Operation not permitted"],
  EEXIST: [17, "File exists"],
  ELOOP: [40, "Too many levels of symbolic links"],
  ENAMETOOLONG: [36, "File name too long"],
};

export function pyOSError(error, filename) {
  const [errno, strerror] = ERRNO[error.code] ?? [1, error.message];
  const name = filename ?? error.path ?? "";
  const message = name
    ? `[Errno ${errno}] ${strerror}: ${pyRepr(String(name))}`
    : `[Errno ${errno}] ${strerror}`;
  if (error.code === "ENOENT") return new PyFileNotFoundError(message);
  if (error.code === "ENOTDIR") return new PyNotADirectoryError(message);
  const wrapped = new Error(message);
  wrapped.name =
    error.code === "EISDIR" ? "IsADirectoryError"
    : error.code === "EACCES" || error.code === "EPERM" ? "PermissionError"
    : error.code === "EEXIST" ? "FileExistsError"
    : "OSError";
  wrapped.code = error.code;
  return wrapped;
}

export function readTextUtf8(filePath) {
  let buffer;
  try {
    buffer = fs.readFileSync(filePath);
  } catch (error) {
    throw pyOSError(error, filePath);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    // Locate the first invalid byte for a Python-style message.
    let position = 0;
    let reason = "invalid start byte";
    outer: for (let i = 0; i < buffer.length; i++) {
      const byte = buffer[i];
      if (byte < 0x80) continue;
      const length =
        byte >= 0xc2 && byte <= 0xdf ? 2
        : byte >= 0xe0 && byte <= 0xef ? 3
        : byte >= 0xf0 && byte <= 0xf4 ? 4
        : 0;
      if (length === 0) {
        position = i;
        break;
      }
      for (let j = 1; j < length; j++) {
        if (i + j >= buffer.length) {
          position = i;
          reason = "unexpected end of data";
          break outer;
        }
        if ((buffer[i + j] & 0xc0) !== 0x80) {
          position = i;
          reason = "invalid continuation byte";
          break outer;
        }
      }
      // Overlong / surrogate / out-of-range sequences: let the decoder
      // be the judge by testing this one sequence.
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(i, i + length));
      } catch {
        position = i;
        break;
      }
      i += length - 1;
    }
    const byte = buffer[position] ?? 0;
    throw new PyValueError(
      `'utf-8' codec can't decode byte 0x${byte.toString(16).padStart(2, "0")} ` +
        `in position ${position}: ${reason}`,
    );
  }
}

export function writeTextUtf8(filePath, text) {
  try {
    fs.writeFileSync(filePath, text, "utf-8");
  } catch (error) {
    throw pyOSError(error, filePath);
  }
}

export function mkdirParents(filePath) {
  try {
    fs.mkdirSync(filePath, { recursive: true });
  } catch (error) {
    throw pyOSError(error, filePath);
  }
  // mkdir(parents=True, exist_ok=True) still raises FileExistsError
  // when the path exists as a file; Node's recursive mkdir does not.
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    throw pyOSError(error, filePath);
  }
  if (!stat.isDirectory()) {
    const error = new Error(`[Errno 17] File exists: ${pyRepr(String(filePath))}`);
    error.name = "FileExistsError";
    throw error;
  }
}

export function existsFs(filePath) {
  try {
    fs.statSync(filePath);
    return true;
  } catch {
    return false;
  }
}

export function isFileFs(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function isDirFs(filePath) {
  try {
    return fs.statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}
