import fs from "node:fs";
import path from "node:path";

export function readJsonFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    throw new Error(`Cannot read ${file}: ${e.code ?? e.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${e.message}`);
  }
}

export function appVersion(root) {
  const version = readJsonFile(path.join(root, "app.json"))?.expo?.version;
  if (typeof version !== "string" || !version) throw new Error("app.json has no expo.version");
  return version;
}

/** Reads `args` against the options a script takes and throws on anything else. `positionals` is a count or `[least, most]`. */
export function parseOptions(args, { flags = [], values = [], positionals = 0 } = {}) {
  const known = [...flags, ...values].join(", ") || "none";
  const set = new Set();
  const given = new Map();
  const bare = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("-")) {
      bare.push(arg);
      continue;
    }
    if (set.has(arg) || given.has(arg)) throw new Error(`Option ${arg} is given twice.`);
    if (flags.includes(arg)) {
      set.add(arg);
    } else if (values.includes(arg)) {
      const value = args[++i];
      if (value === undefined || value === "" || value.startsWith("-")) throw new Error(`Option ${arg} needs a value.`);
      given.set(arg, value);
    } else {
      throw new Error(`Unknown option ${arg}. Options: ${known}.`);
    }
  }
  const [least, most] = Array.isArray(positionals) ? positionals : [positionals, positionals];
  if (bare.length < least || bare.length > most) {
    const wanted = least === most ? `${least}` : `${least} to ${most}`;
    throw new Error(`Expected ${wanted} argument(s), got ${bare.length}${bare.length ? `: ${bare.join(" ")}` : ""}.`);
  }
  return { flag: (name) => set.has(name), opt: (name) => given.get(name) ?? null, positionals: bare };
}

export function commandOptions(spec, fail, usage) {
  try {
    return parseOptions(process.argv.slice(2), spec);
  } catch (e) {
    return fail(usage ? `${e.message}\n  ${usage}` : e.message);
  }
}

/** A script's own error prints as its message, any other with its stack. */
export function failureText(error) {
  if (!(error instanceof Error)) return String(error);
  return error.constructor === Error ? error.message : (error.stack ?? error.message);
}
