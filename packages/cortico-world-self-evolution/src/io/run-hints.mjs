export function failedTailHint({exitCode, output}) {
  if (!Number.isSafeInteger(exitCode) || exitCode <= 0 || typeof output !== 'string' || output.length < 500) return '';
  const tail = output.slice(-8192).replace(/\x1b\[[0-9;]*m/g, '').trimEnd();
  if (!tail) return '';
  const lines = tail.split(/\r?\n/);
  const last = lines.at(-1);
  const summary = lines.slice(-14).join('\n');
  if (/^FAILED \((?:failures|errors|unexpected successes)=[1-9]\d*(?:, [a-z ]+=\d+)*\)$/.test(last)
      && /^Ran \d+ tests? in /m.test(summary)) {
    return 'hint: code=E_RUN_TEST_FAILURE unittest reported failures. Check the first failing test.';
  }
  if (/^(?:# |ℹ )fail [1-9]\d*\s*$/m.test(summary) && /^(?:# |ℹ )tests \d+\s*$/m.test(summary)) {
    return 'hint: code=E_RUN_TEST_FAILURE Test runner reported failures. Check the first failing test.';
  }
  if (/^(?:=+ )?(?:\d+ \w+, )*[1-9]\d* failed\b.*\bin \d+(?:\.\d+)?s\b/.test(last)
      && /\bshort test summary info\b|\bpytest\b/.test(tail)) {
    return 'hint: code=E_RUN_TEST_FAILURE pytest reported failures. Check the first failing test.';
  }
  if (exitCode === 2 && /^(?:[^:\r\n]{1,130}: )?error: (?:unrecognized arguments|the following arguments are required|argument .+: invalid choice|option .+ requires)/.test(last) && /^usage: /im.test(tail)) {
    return 'hint: code=E_RUN_CLI_ARGUMENTS Command argument error. Compare the invocation with the usage line.';
  }
  if (/^(?:[^:\r\n]{1,128}: ){1,4}[^:\r\n]{1,512}: No such file or directory$/.test(last)) {
    return 'hint: code=E_RUN_MISSING_PATH A path was not found. Confirm the working directory and path.';
  }
  if (!/^Traceback \(most recent call last\):\s*$/m.test(tail)) return '';
  if (/^FileNotFoundError: \[Errno 2\]/.test(last)) {
    return 'hint: code=E_RUN_MISSING_PATH Python reported a missing path. Check the working directory and executable.';
  }
  if (/^(?:ModuleNotFoundError|ImportError):/.test(last)) {
    return 'hint: code=E_RUN_IMPORT Python import failed. Check the module path and active interpreter.';
  }
  if (/^TimeoutError(?::|$)/.test(last)) {
    return 'hint: code=E_RUN_TIMEOUT Python reported a timeout. Check the current state before retrying.';
  }
  const exc = /^(AttributeError|IndexError|KeyError|NameError|TypeError|ValueError|AssertionError|UnicodeDecodeError|RuntimeError|OSError|json\.decoder\.JSONDecodeError)(?::|$)/.exec(last);
  if (!exc) return '';
  return `hint: code=E_RUN_PYTHON Python traceback ends with ${exc[1]}. Check the last stack frame.`;
}

// W1152: a secondary, receipt-backed diagnosis only. Check the final shell
// diagnostic in process. Do not run a preflight child or print its input.
export function shellFailureAdvice({exitCode, output, script}) {
  if ((exitCode !== 2 && exitCode !== 127) || !script || !output) return '';
  const last = output.slice(-4096).trimEnd().split(/\r?\n/).slice(-2);
  const end = last.at(-1);
  if (exitCode === 127) {
    if (/^(?:(?:\/usr)?\/bin\/)?-?(?:bash|sh): (?:-c: )?(?:line \d+: )?[^:\n]{1,128}: command not found$/.test(end)) {
      return 'hint: code=E_SH_COMMAND_NOT_FOUND Check the executable name, spacing and PATH in this shell.';
    }
    return '';
  }
  const diagnostic = /^(?:(?:\/usr)?\/bin\/)?-?(?:bash|sh): (?:-c: )?(?:line \d+: )?(?:syntax error(?:$|[: ]+)|unexpected EOF while looking for matching )/;
  if (diagnostic.test(end) || (last.length > 1 && diagnostic.test(last[0]) &&
      /^(?:(?:\/usr)?\/bin\/)?-?(?:bash|sh): (?:-c: )?line \d+: /.test(end))) {
    return 'hint: code=E_SH_SYNTAX Check quotes and block endings with bash -n on the saved script.';
  }
  return '';
}

export function invalidWaitError(wait, maxSec) {
  const prefix = `wait must be 0..${maxSec} seconds`;
  const numericString = typeof wait === 'string' && wait.length <= 24 && /^\s*\d{1,6}\s*$/.test(wait);
  const n = numericString ? Number(wait) : wait;
  let extra = `Pass an integer number of seconds, for example {"wait":15}.`;
  if (Number.isSafeInteger(n) && n >= 1000 && n <= maxSec * 1000) {
    extra = `For milliseconds converted to whole seconds, use {"wait":${Math.ceil(n / 1000)}}.`;
  } else if (numericString && n <= maxSec) {
    extra = `Use an unquoted number such as {"wait":${n}}.`;
  } else if (Number.isFinite(n) && n > maxSec) {
    extra = `Maximum ${maxSec} seconds. Use {"wait":${maxSec}} or less.`;
  }
  return new RangeError(`${prefix}. ${extra}`);
}
