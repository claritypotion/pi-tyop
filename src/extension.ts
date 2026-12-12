import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import { isBuiltinDictionaryId, type SkippedDictionary } from "./dictionary.ts";
import { PersonalWordFile, type PersonalWordEdit } from "./personal-word-file.ts";
import { PersonalWords } from "./personal-words.ts";
import { createPiEditorHost } from "./pi-editor-host.ts";
import { readSettingsFile, updateSettingsFile } from "./settings-file.ts";
import { showSettingsPanel, type DictionaryChoice } from "./settings-panel.ts";
import { DEFAULT_TYOP_SETTINGS, dictionaryLabel, NO_KEY } from "./settings.ts";
import { SpellSession } from "./spell-session.ts";
import { loadSpellWorker } from "./spell-worker-client.ts";
import { findSystemDictionary, listSystemDictionaries } from "./system-dictionaries.ts";
import { normalizePersonalWord } from "./word.ts";

const USAGE = "Usage: /tyop [on|off] or /tyop add|remove WORD [--session]";
const WORD_USAGE = "Usage: /tyop add|remove WORD [--session] (one word)";

type Command =
  | { action: "on" | "off" | "settings" }
  | { action: PersonalWordEdit; word: string; temporary: boolean }
  | { action: "invalid"; usage: string };

/** Exported so tests can check command routing and usage without registering a Pi extension. */
export function parseCommand(args: string): Command {
  const arg = args.trim();
  if (!arg) return { action: "settings" };
  if (arg === "on" || arg === "off") return { action: arg };
  const [action, input, scope, ...extra] = arg.split(/\s+/);
  if (action !== "add" && action !== "remove") return { action: "invalid", usage: USAGE };
  const word = normalizePersonalWord(input ?? "");
  if (!word || (scope !== undefined && scope !== "--session") || extra.length) {
    return { action: "invalid", usage: WORD_USAGE };
  }
  return { action, word, temporary: scope === "--session" };
}

function wordEditMessage(action: PersonalWordEdit, word: string, label: string, changed: boolean): string {
  if (action === "add") return changed ? `Added ${word} to your ${label}` : `${word} is already in your ${label}`;
  return changed ? `Removed ${word} from your ${label}` : `${word} is not in your ${label}`;
}

type UI = ExtensionContext["ui"];
type EditorHost = ReturnType<typeof createPiEditorHost>;

async function readGlobalSettings(ui: UI, path: string) {
  try {
    return await readSettingsFile(path);
  } catch (error) {
    ui.notify(error instanceof Error ? error.message : String(error), "warning");
    return undefined;
  }
}

function folder(aff: string): string {
  const dir = dirname(aff);
  const home = homedir();
  return dir === home || dir.startsWith(home + sep) ? `~${dir.slice(home.length)}` : dir;
}

/** Installed system dictionaries, plus selected ones that have gone missing. A dictionary that failed to load says why. */
async function systemDictionaryChoices(selected: readonly string[], skipped: readonly SkippedDictionary[]): Promise<DictionaryChoice[]> {
  const installed = await listSystemDictionaries();
  const listed = new Set(installed.map(({ id }) => id));
  const others = selected.filter((id) => !isBuiltinDictionaryId(id) && !listed.has(id));
  const found = await Promise.all(others.map((id) => findSystemDictionary(id)));
  const failures = new Map(skipped.map(({ id, reason }) => [id, `Could not load: ${reason}`]));
  return [
    ...installed.map(({ id, aff }) => ({ id, note: failures.get(id) ?? folder(aff) })),
    ...others.map((id, index) => ({ id, note: found[index] ? failures.get(id) ?? folder(found[index].aff) : "Not installed. Turn off to remove it." })),
  ];
}

const reportedSkips = new WeakMap<SpellSession, Set<string>>();

/** Warn about each skipped dictionary once per session; the settings panel keeps showing the reason. */
function reportSkippedDictionaries(session: SpellSession, ui: UI) {
  const reported = reportedSkips.get(session) ?? new Set<string>();
  reportedSkips.set(session, reported);
  const fresh = session.skippedDictionaries.filter(({ id, reason }) => !reported.has(`${id}\n${reason}`));
  if (!fresh.length) return;
  for (const { id, reason } of fresh) reported.add(`${id}\n${reason}`);
  ui.notify(`Could not load ${fresh.map(({ id, reason }) => `${id} (${reason})`).join(", ")}. Other dictionaries are still checked.`, "warning");
}

async function editWord(session: SpellSession, editor: EditorHost, ui: UI, command: Extract<Command, { word: string }>) {
  const { action, word, temporary } = command;
  const label = temporary ? "session word list" : "personal word list";
  try {
    const result = await session.editWord(action, word, temporary);
    if (!result || session.closed) return;
    if (result.redraw && session.active) editor.redraw();
    ui.notify(wordEditMessage(action, word, label, result.changed), "info");
    if (result.lockReleaseWarning) ui.notify(result.lockReleaseWarning, "warning");
  } catch (error) {
    if (session.closed) return;
    const reason = error instanceof Error ? error.message : "Unknown error";
    ui.notify(`Could not edit your ${label}: ${reason}`, "error");
  }
}

async function setActivation(
  session: SpellSession, editor: EditorHost, ui: UI, action: "on" | "off" | "sync-selection",
  ids: readonly string[], announce = false,
) {
  // Only a fresh enable can install the wrapper, synchronously before waiting
  // for a worker. Startup completion and settings swaps only verify ownership.
  const result = await session.activate({
    action, ids,
    checkEditor: () => editor.checkAttachment(ui),
    prepareEditor: action === "on" ? (isRequested) => editor.attach(ui, isRequested) : undefined,
    retryReplacedEditor: action === "on" && announce,
  });
  if (session.closed) return;
  switch (result.status) {
    case "coalesced":
      if (action === "on" && announce && session.activationState === "loading") ui.notify("Spell dictionaries are still loading.", "info");
      break;
    case "selection-unchanged":
    case "no-active-checker":
    case "closed":
    case "superseded":
      break;
    case "off":
      editor.reset();
      ui.notify("Spell underlines off", "info");
      break;
    case "on":
      if (!session.active) break;
      if (result.wordListUnreadable) ui.notify("Could not read your personal word list; keeping the last known list.", "warning");
      reportSkippedDictionaries(session, ui);
      editor.redraw();
      if (announce) {
        const skipped = new Set(session.skippedDictionaries.map(({ id }) => id));
        ui.notify(`Spell underlines on (${dictionaryLabel(ids.filter((id) => !skipped.has(id)))})`, "info");
      }
      break;
    case "dictionary-failed":
      ui.notify(ids.every(isBuiltinDictionaryId)
        ? "Could not load the bundled spell dictionary. Reinstall Tyop from a complete package and retry."
        : `Could not load the selected dictionaries (${ids.join(", ")}). Check that they are installed, or change the selection in /tyop.`, "error");
      break;
    case "draft-present":
      editor.reset();
      ui.notify("Enable spell underlines before composing a draft; first enable recreates the editor.", "warning");
      break;
    case "unsupported-editor":
      editor.reset();
      ui.notify("This Pi editor does not expose a compatible layout for spell underlines.", "warning");
      break;
    case "editor-replaced":
      editor.reset();
      ui.notify("Pi's editor was replaced. Retry /tyop on before composing a draft.", "warning");
      break;
  }
}

export default function tyopExtension(pi: ExtensionAPI): Promise<void> {
  return registerTyop(pi, loadSpellWorker);
}

/** Resolves once the suggestion key is registered; everything else is registered before it returns. */
export function registerTyop(pi: ExtensionAPI, load: ConstructorParameters<typeof SpellSession>[1]): Promise<void> {
  // Keep the original on-disk location so renaming doesn't lose saved words.
  const wordPath = join(getAgentDir(), "pi-spell", "words", "en.txt");
  const globalPath = join(getAgentDir(), "tyop.json");
  let settings = DEFAULT_TYOP_SETTINGS;
  let activeKey = NO_KEY;
  let sessionUI: UI | undefined;
  const session = new SpellSession(new PersonalWords(new PersonalWordFile(wordPath)), load, () => {
    try { editor.reset(); } finally {
      sessionUI?.notify("Tyop's spell checker stopped. Spell underlines are off; retry with /tyop on or in Tyop settings.", "warning");
    }
  });
  const editor = createPiEditorHost(session);

  /** Take settings as read from the file. The suggestion list moves at once; dictionaries wait for the caller. */
  function adopt(ui: UI, next: typeof settings) {
    settings = next;
    editor.setPlace(ui, next.suggestionPlace);
  }

  function startInBackground(ui: UI, action: "on" | "sync-selection", announce = false) {
    void setActivation(session, editor, ui, action, settings.dictionaries, announce).catch(() => {
      if (!session.closed) ui.notify("Could not enable spell underlines. Retry with /tyop on.", "error");
    });
  }

  // Pi runs this after every session_start handler (including pi-vim's).
  // The adapter still declines a factory swap if any handler supplied a draft.
  pi.on("resources_discover", async (_event, { mode, ui }) => {
    if (mode !== "tui") return;
    sessionUI = ui;
    const saved = await readGlobalSettings(ui, globalPath);
    if (session.closed) return;
    adopt(ui, saved ?? DEFAULT_TYOP_SETTINGS);
    if (settings.enabled) {
      // Install the dormant render wrapper now, but don't gate Pi startup on
      // worker readiness. SpellSession owns and cancels the detached request.
      startInBackground(ui, "on");
    }
  });
  pi.on("session_shutdown", async () => {
    try { editor.close(); } finally { await session.close(); }
  });
  function setSession(ui: UI, enabled: boolean): Promise<void> {
    return setActivation(session, editor, ui, enabled ? "on" : "off", settings.dictionaries, enabled);
  }

  async function configure(ui: UI) {
    const saved = await readGlobalSettings(ui, globalPath);
    if (session.closed) return;
    if (saved) adopt(ui, saved);
    const choices = await systemDictionaryChoices(settings.dictionaries, session.skippedDictionaries);
    if (session.closed) return;
    const effectiveState = () => editor.checkAttachment(ui) === "ready" ? session.activationState : "off";
    await showSettingsPanel(ui, effectiveState, saved, (enabled) => setSession(ui, enabled), async (change) => {
      if (session.closed) return undefined;
      const result = await updateSettingsFile(globalPath, change);
      if (!session.closed) {
        adopt(ui, result.settings);
        if (result.status === "saved") {
          ui.notify(change.kind !== "suggestion-key" ? "Global defaults saved"
            : settings.suggestionKey === activeKey ? "Suggestion key saved" : "Suggestion key saved. Run /reload to use it.", "info");
        }
        if (result.lockReleaseWarning) ui.notify(result.lockReleaseWarning, "warning");
        // Keep the panel responsive if a save retargets the initial background load.
        if (session.activationState === "loading") startInBackground(ui, "sync-selection", true);
        else await setActivation(session, editor, ui, "sync-selection", settings.dictionaries, true);
      }
      return result;
    }, choices, activeKey);
  }

  pi.registerCommand("tyop", {
    description: "Open Tyop settings or add/remove personal words",
    handler: async (args, { mode, hasUI, ui }) => {
      if (session.closed) return;
      if (mode !== "tui") {
        if (hasUI) ui.notify("/tyop requires the interactive TUI", "warning");
        return;
      }
      sessionUI = ui;
      const command = parseCommand(args);
      if (command.action === "invalid") ui.notify(command.usage, "warning");
      else if ("word" in command) await editWord(session, editor, ui, command);
      else if (command.action === "settings") await configure(ui);
      else await setSession(ui, command.action === "on");
    },
  });

  // Pi 1.8 reads extension shortcuts once per load, so the key is read here, while
  // Pi awaits this factory, and a changed key takes effect after /reload.
  // An unreadable file is reported when the session starts.
  return readSettingsFile(globalPath).catch(() => DEFAULT_TYOP_SETTINGS).then(({ suggestionKey }) => {
    activeKey = suggestionKey;
    if (activeKey === NO_KEY) return;
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- Settings check the format; a key Pi does not know never fires.
    pi.registerShortcut(activeKey as KeyId, {
      description: "List suggestions for the misspelled word at the cursor; repeat to write the next one",
      handler: ({ mode, ui }) => mode === "tui" ? editor.fix(ui) : undefined,
    });
  });
}
