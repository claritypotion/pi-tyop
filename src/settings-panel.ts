import { DynamicBorder, getSettingsListTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, SettingsList, Text, type SettingItem } from "@earendil-works/pi-tui";
import { BUILTIN_DICTIONARY_IDS, dictionaryName, isBuiltinDictionaryId } from "./dictionary.ts";
import { dictionaryLabel, type TyopSettings, type TyopSettingsChange, type TyopSettingsUpdate } from "./settings.ts";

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
    const nativeTheme = getSettingsListTheme();
    const listTheme = { ...nativeTheme, hint: (text: string) => nativeTheme.hint(text.replace("to cancel", "to close")) };
    const submenuTheme = { ...nativeTheme, hint: (text: string) => nativeTheme.hint(text.replace("to cancel", "to go back")) };
    const sessionItem: SettingItem = {
      id: "session-enabled", label: "Session spell checking", currentValue: sessionState(),
      values: ["off", "on"], description: "This session only.",
    };
    const globalItem = toggle("global-enabled", "Global spell checking", global?.enabled, "Default for new sessions.");
    const packItems = new Map(BUILTIN_DICTIONARY_IDS.map((id) =>
      [id, toggle(id, `${dictionaryName(id)} (${id})`, global?.dictionaries.includes(id))]));
    function clearPackNotes() {
      for (const item of packItems.values()) delete item.description;
    }
    const dictionariesItem: SettingItem = {
      id: "dictionaries",
      label: "Dictionaries",
      currentValue: global ? dictionaryLabel(global.dictionaries) : "unavailable",
      description: global ? "Shared by all projects." : "Fix tyop.json to edit global settings.",
    };
    if (global) {
      dictionariesItem.submenu = (_value, back) => {
        clearPackNotes();
        return new SettingsList([...packItems.values()], packItems.size, submenuTheme, changeDictionary, () => back());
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
      if (pending || !global || !isBuiltinDictionaryId(id)) {
        refreshValues();
        return;
      }
      clearPackNotes();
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
    panel.addChild(new Text("Tyop settings", 2, 0));
    panel.addChild(list);
    panel.addChild(new DynamicBorder((line) => theme.fg("border", line)));
    return panel;
  }, { overlay, blocked: { kind: "question", message: "Tyop settings" } });
}
