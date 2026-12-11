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
  let instance: { published: EditorFactory | undefined } | undefined;
  let attachment: ReturnType<typeof installUnderline>;
  let requestRender: (() => void) | undefined;
  let closed = false;

  function releaseInstance() {
    const previous = attachment;
    instance = undefined;
    attachment = undefined;
    requestRender = undefined;
    previous?.detach();
  }

  function retireFactory() {
    factory = undefined;
    releaseInstance();
  }

  function checkAttachment(ui: UI): "ready" | "editor-replaced" | "unsupported-editor" {
    if (!instance) return "editor-replaced";
    try {
      if (ui.getEditorComponent() === instance.published) return attachment ? "ready" : "unsupported-editor";
      retireFactory();
      return "editor-replaced";
    } catch {
      retireFactory();
      return "unsupported-editor";
    }
  }

  return {
    attach(ui: UI, isRequested?: () => boolean): "ready" | "draft-present" | "unsupported-editor" {
      if (closed) return "unsupported-editor";
      const state = checkAttachment(ui);
      if (state !== "editor-replaced") return state;
      try {
        const current = ui.getEditorComponent();
        // Pi transfers text on a factory swap, not cursor or mode. In particular,
        // pi-vim's Ex bridge may invoke this command over a live draft.
        if (ui.getEditorText().length > 0) return "draft-present";
        // Host callbacks can replace the editor or cancel activation during preparation.
        if (ui.getEditorComponent() !== current || closed || isRequested?.() === false) return "unsupported-editor";

        const wrapper: EditorFactory = (tui, theme, keys) => {
          // Pi publishes the outer factory before it delegates. Track that
          // identity for this instance, separately from our live wrapper.
          // Pi offers no way to check whether the caller returns this editor.
          let owner: typeof instance;
          if (factory === wrapper) {
            try { owner = { published: ui.getEditorComponent() }; }
            catch { retireFactory(); }
          }
          const base = current ? current(tui, theme, keys) : new CustomEditor(tui, theme, keys, { embedWorkingStatus: true });
          if (!owner || factory !== wrapper) return base;
          releaseInstance();
          instance = owner;
          const stillCurrent = () => instance === owner && checkAttachment(ui) === "ready";
          const redraw = () => { if (stillCurrent()) tui.requestRender(); };
          // Direct replacements need not call our factory at all. Check also
          // before rendering or reading the draft for a pending scan result.
          attachment = installUnderline(base, () => stillCurrent() ? session.checker : undefined, () => session.checkerVersion, {
            requestRender: redraw,
            stillCurrent,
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
        retireFactory();
        return "unsupported-editor";
      }
    },
    checkAttachment,
    redraw() {
      requestRender?.();
    },
    reset() {
      attachment?.reset();
      requestRender?.();
    },
    close() {
      closed = true;
      // Restoring the factory via Pi would recreate the editor, and could also
      // clobber a newer factory. Retire ours in place and detach only our render.
      retireFactory();
    },
  };
}
