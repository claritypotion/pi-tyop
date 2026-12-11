import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, isAbsolute, join } from "node:path";

export type SystemDictionary = { id: string; aff: string; dic: string };

/** A Hunspell file stem such as `de_DE` or `sr_RS@latin`; never a path. */
export function isSystemDictionaryId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][\w.@+-]{0,63}$/.test(value);
}

function absoluteEntries(list: string | undefined): string[] {
  return (list ?? "").split(delimiter).filter(isAbsolute);
}

/** The folders the `hunspell` command searches, in its order. */
export function systemDictionaryDirectories(
  env: NodeJS.ProcessEnv = process.env, platform: string = process.platform, home: string = homedir(),
): string[] {
  const xdgHome = env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : join(home, ".local", "share");
  const dirs = absoluteEntries(env.DICPATH);
  if (platform === "win32") {
    dirs.push(join(home, "AppData", "Roaming", "hunspell"));
  } else {
    const xdgDirs = absoluteEntries(env.XDG_DATA_DIRS);
    for (const dir of [xdgHome, ...(xdgDirs.length ? xdgDirs : ["/usr/local/share", "/usr/share"])]) dirs.push(join(dir, "hunspell"));
    dirs.push("/usr/share/hunspell", "/usr/share/myspell", "/usr/share/myspell/dicts");
    if (platform === "darwin") dirs.push("/Library/Spelling", join(home, "Library", "Spelling"));
  }
  return [...new Set(dirs)];
}

async function isFile(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined))?.isFile() === true;
}

export async function findSystemDictionary(
  id: string, dirs: readonly string[] = systemDictionaryDirectories(),
): Promise<SystemDictionary | undefined> {
  if (!isSystemDictionaryId(id)) return undefined;
  for (const dir of dirs) {
    const aff = join(dir, `${id}.aff`);
    const dic = join(dir, `${id}.dic`);
    // eslint-disable-next-line no-await-in-loop -- The first folder with a complete pair wins.
    if (await isFile(aff) && await isFile(dic)) return { id, aff, dic };
  }
  return undefined;
}

/** Every installed pair, sorted by name. Distributions link regional names to one file; list that file once. */
export async function listSystemDictionaries(dirs: readonly string[] = systemDictionaryDirectories()): Promise<SystemDictionary[]> {
  const found = new Map<string, SystemDictionary>();
  for (const dir of dirs) {
    // eslint-disable-next-line no-await-in-loop -- Earlier folders take precedence.
    const names = new Set(await readdir(dir).catch(() => []));
    for (const name of names) {
      const id = name.endsWith(".aff") ? name.slice(0, -4) : "";
      if (!isSystemDictionaryId(id) || found.has(id) || !names.has(`${id}.dic`)) continue;
      const pair = { id, aff: join(dir, name), dic: join(dir, `${id}.dic`) };
      // eslint-disable-next-line no-await-in-loop -- Bounded by one folder listing.
      if (await isFile(pair.aff) && await isFile(pair.dic)) found.set(id, pair);
    }
  }
  const targets = await Promise.all([...found.values()].map(async (pair) => {
    const [aff, dic] = await Promise.all([pair.aff, pair.dic].map((path) => realpath(path).catch(() => path)));
    const target = basename(aff ?? "", ".aff");
    return { pair, alias: target !== pair.id && target === basename(dic ?? "", ".dic") && found.has(target) };
  }));
  return targets.filter(({ alias }) => !alias).map(({ pair }) => pair).toSorted((a, b) => a.id.localeCompare(b.id));
}
