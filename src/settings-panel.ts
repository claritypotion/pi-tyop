import { DynamicBorder, getSettingsListTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, SettingsList, Text, visibleWidth, type SettingItem } from "@earendil-works/pi-tui";
import { BUILTIN_DICTIONARY_IDS, dictionaryName } from "./dictionary.ts";
import { dictionaryLabel, type TyopSettings, type TyopSettingsChange, type TyopSettingsUpdate } from "./settings.ts";

/** A system dictionary to offer; `note` says where it is, or that it is missing. */
export type DictionaryChoice = { id: string; note: string };

const TITLE = "Tyop settings";
// SettingsList aligns the value column only for labels up to this width.
const MAX_LABEL_WIDTH = 36;

function fit(text: string, width: number): string {
  return visibleWidth(text) <= width ? text : `${Array.from(text).slice(0, width - 1).join("")}…`;
}

/** "German (Germany) (de_DE_frami)", shortening the name before the file name. */
function packLabel(id: string): string {
  const name = dictionaryName(id);
  const suffix = ` (${id})`;
  const room = MAX_LABEL_WIDTH - suffix.length;
  return name === id || room < 8 ? fit(id, MAX_LABEL_WIDTH) : fit(name, room) + suffix;
}

function onOff(enabled: boolean): string {
  return enabled ? "on" : "off";
}

function toggle(id: string, label: string, enabled: boolean | undefined, description?: string): SettingItem {
  if (enabled === undefined) return { id, label, currentValue: "unavailable", description: "Fix tyop.json to edit global settings." };
  return { id, label, currentValue: onOff(enabled), values: ["on", "off"], ...(description && { description }) };
}

export function showSettingsPanel(
  ui: ExtensionContext["ui"], sessionState: () => "on" | "loading" | "off", globalSettings: TyopSettings | undefined,
  setSession: (enabled: boolean) => Promise<void>, updateGlobal: (change: TyopSettingsChange) => Promise<TyopSettingsUpdate | undefined>,
  systemDictionaries: readonly DictionaryChoice[] = [],
): Promise<void> {
  // Inline dialogs restore draft text with setText(); an overlay avoids resetting
  // editor state if pi-vim opened the panel over a draft via its Ex bridge.
  const overlay = ui.getEditorText().length > 0;
  return ui.custom<void>((tui, theme, keys, done) => {
    let global = globalSettings;
    let pending = false;
    let disposed = false;
    let deferredEscape: string | undefined;
    function dispose() {
      disposed = true;
      deferredEscape = undefined;
    }
    function reportError(error: unknown) {
      if (!disposed) ui.notify(error instanceof Error ? error.message : String(error), "error");
    }
    const title = new Text(TITLE, 2, 0);
    const nativeTheme = getSettingsListTheme();
    const listTheme = { ...nativeTheme, hint: (text: string) => nativeTheme.hint(text.replace("to cancel", "to close")) };
    const submenuTheme = { ...nativeTheme, hint: (text: string) => nativeTheme.hint(text.replace("to cancel", "to go back")) };
    const sessionItem: SettingItem = {
      id: "session-enabled", label: "Session spell checking", currentValue: sessionState(),
      values: ["off", "on"], description: "This session only.",
    };
    const globalItem = toggle("global-enabled", "Global spell checking", global?.enabled, "Default for new sessions.");
    const packNotes = new Map<string, string | undefined>(BUILTIN_DICTIONARY_IDS.map((id) => [id, undefined]));
    const byName = systemDictionaries.toSorted((a, b) => dictionaryName(a.id).localeCompare(dictionaryName(b.id)));
    for (const { id, note } of byName) if (!packNotes.has(id)) packNotes.set(id, note);
    const packItems = new Map([...packNotes.keys()].map((id) => [id, toggle(id, packLabel(id), global?.dictionaries.includes(id))]));
    function resetPackNotes() {
      for (const [id, item] of packItems) {
        const note = packNotes.get(id);
        if (note === undefined) delete item.description;
        else item.description = note;
      }
    }
    const dictionariesItem: SettingItem = {
      id: "dictionaries",
      label: "Dictionaries",
      currentValue: global ? dictionaryLabel(global.dictionaries) : "unavailable",
      description: global ? "Shared by all projects." : "Fix tyop.json to edit global settings.",
    };
    if (global) {
      dictionariesItem.submenu = (_value, back) => {
        resetPackNotes();
        const items = [...packItems.values()];
        const search = { enableSearch: items.length > 10 };
        title.setText(`${TITLE} › ${dictionariesItem.label}`);
        return new SettingsList(items, Math.min(items.length, 10), submenuTheme, changeDictionary, () => {
          title.setText(TITLE);
          back();
        }, search);
      };
    }
    const items = [sessionItem, globalItem, dictionariesItem];

    function refreshValues() {
      sessionItem.currentValue = sessionState();
      if (!global) return;
      globalItem.currentValue = onOff(global.enabled);
      dictionariesItem.currentValue = dictionaryLabel(global.dictionaries);
      for (const [id, item] of packItems) item.currentValue = onOff(global.dictionaries.includes(id));
    }

    async function commit(change: () => Promise<void>) {
      pending = true;
      try {
        await change();
      } catch (error) {
        reportError(error);
      } finally {
        // Pi can remove the panel and leave custom() pending on session switch.
        if (!disposed) {
          refreshValues();
          pending = false;
          if (deferredEscape !== undefined) {
            const data = deferredEscape;
            deferredEscape = undefined;
            list.handleInput(data);
          }
          if (!disposed) tui.requestRender();
        }
      }
    }

    function commitGlobal(change: TyopSettingsChange) {
      commit(async () => {
        const result = await updateGlobal(change);
        if (!result) return;
        global = result.settings;
        if (change.kind === "dictionary" && result.status === "last-dictionary") {
          const item = packItems.get(change.id);
          if (item) item.description = "Keep at least one dictionary selected.";
        }
      }).catch(reportError);
    }

    function changeDictionary(id: string, value: string) {
      if (disposed) return;
      if (pending || !global || !packItems.has(id)) {
        refreshValues();
        return;
      }
      resetPackNotes();
      commitGlobal({ kind: "dictionary", id, enabled: value === "on" });
    }

    const list = new SettingsList(items, items.length, listTheme, (id, value) => {
      // SettingsList mutates the row before onChange, including on mouse clicks.
      if (disposed) return;
      if (pending) {
        refreshValues();
        return;
      }
      const enabled = value === "on";
      // Re-read live intent: loading can be cancelled and a worker may have
      // become ready (or failed) since the last frame.
      if (id === "session-enabled") commit(() => setSession(sessionState() === "off")).catch(reportError);
      else if (id === "global-enabled" && global) commitGlobal({ kind: "enabled", enabled });
    }, () => {
      if (disposed) return;
      dispose();
      done();
    });

    const panel = new class extends Container {
      readonly capturesViewportInput = list.capturesViewportInput;

      dispose = dispose;

      render(width: number) {
        sessionItem.currentValue = sessionState();
        return super.render(width);
      }

      handleInput(data: string) {
        if (disposed) return;
        if (pending) {
          if (keys.matches(data, "tui.select.cancel")) deferredEscape = data;
          return;
        }
        list.handleInput(data);
        if (!disposed) tui.requestRender();
      }
    }();
    panel.addChild(new DynamicBorder((line) => theme.fg("border", line)));
    panel.addChild(title);
    panel.addChild(list);
    panel.addChild(new DynamicBorder((line) => theme.fg("border", line)));
    return panel;
  }, { overlay, blocked: { kind: "question", message: TITLE } });
}
