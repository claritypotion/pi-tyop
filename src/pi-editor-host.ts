import { CustomEditor, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { installUnderline } from "./editor.ts";
import { createLatestScan } from "./spell-render-state.ts";
import type { SpellSession } from "./spell-session.ts";

type UI = ExtensionContext["ui"];
type EditorFactory = NonNullable<ReturnType<UI["getEditorComponent"]>>;

/** Own the factory wrapper and the render patch on its current editor instance. */
export function createPiEditorHost(session: Pick<SpellSession, "active" | "checker" | "checkerVersion">) {
  const scheduler = createLatestScan(); // Keep the physical scan slot across editor replacements.
  let factory: EditorFactory | undefined;
  let attachment: ReturnType<typeof installUnderline>;
  let requestRender: (() => void) | undefined;

  function releaseInstance() {
    attachment?.detach();
    attachment = undefined;
    requestRender = undefined;
  }

  return {
    attach(ui: UI): "ready" | "draft-present" | "unsupported-editor" {
      try {
        const current = ui.getEditorComponent();
        if (factory && current === factory) return attachment ? "ready" : "unsupported-editor";
        // Pi transfers text on a factory swap, not cursor or mode. In particular,
        // pi-vim's Ex bridge may invoke this command over a live draft.
        if (ui.getEditorText().length > 0) return "draft-present";

        releaseInstance();
        const wrapper: EditorFactory = (tui, theme, keys) => {
          const base = current ? current(tui, theme, keys) : new CustomEditor(tui, theme, keys, { embedWorkingStatus: true });
          // Another extension may have captured this factory. Old wrappers become inert.
          if (factory !== wrapper) return base;
          releaseInstance();
          const redraw = () => tui.requestRender();
          attachment = installUnderline(base, () => session.checker, () => session.checkerVersion, {
            requestRender: redraw,
            scheduler,
            onDiagnostic(issue) {
              if (!session.active) return;
              if (issue === "unsupported-host") ui.notify("Tyop could not read this Pi editor's layout; leaving the draft unmodified.", "warning");
              if (issue === "scanner-failure") ui.notify("Tyop could not check this draft; leaving it unmodified.", "warning");
            },
          });
          if (attachment) requestRender = redraw;
          return base;
        };
        factory = wrapper;
        ui.setEditorComponent(wrapper);
        return attachment ? "ready" : "unsupported-editor";
      } catch {
        factory = undefined;
        releaseInstance();
        return "unsupported-editor";
      }
    },
    checkAttachment(ui: UI): "ready" | "editor-replaced" | "unsupported-editor" {
      try {
        if (!factory || ui.getEditorComponent() !== factory) return "editor-replaced";
        return attachment ? "ready" : "unsupported-editor";
      } catch {
        return "unsupported-editor";
      }
    },
    redraw() {
      requestRender?.();
    },
    reset() {
      attachment?.reset();
      requestRender?.();
    },
    close() {
      // Restoring the factory via Pi would recreate the editor, and could also
      // clobber a newer factory. Retire ours in place and detach only our render.
      factory = undefined;
      releaseInstance();
    },
  };
}
