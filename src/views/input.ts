// A CodeMirror 6 editor for Numbat code, shared by every surface where the user writes it outside a
// note: the REPL input (views/repl.ts), the Numbat property field (properties/type.ts), and — in
// `document` mode — a whole `.nbt` file (views/nbt.ts). It hosts Numbat syntax highlighting, the
// `\code` completer, expression completion with signatures and documentation, the
// incomplete-expression hint, and — when Obsidian's Vim mode is on — vim key bindings. It exposes a
// small, textarea-like surface (value get/set, focus, highlight toggle) and reports input events
// back through a host interface.
//
// What differs between the consumers is the *host*, not the editor: the REPL supplies history
// recall and Ctrl+L, the property field supplies neither and asks for `singleLine` (a YAML value is
// one line, and Enter commits it), and a `.nbt` file asks for `document` (Enter is a newline, there
// is nothing to submit to, and the hints cover every line rather than the last).
//
// Behavior parity with the old textarea:
//   * Enter submits, Shift+Enter inserts a newline; while the soft keyboard is up Enter inserts a
//     newline (there is no Shift key — submission is via the mobile button), matching
//     `softKeyboardUp`.
//   * Arrow Up/Down recall history, but only when the caret is on the first/last line, so arrows
//     still move within a multi-line entry.
//   * A completed `\code` expands to its glyph as you type (fence-free — the whole input is
//     Numbat), and a completer offers `\code`s and, behind the history leader, previous inputs.

import {
  acceptCompletion,
  autocompletion,
  type Completion,
  completionKeymap,
  type CompletionResult,
  type CompletionSource,
  completionStatus,
  moveCompletionSelection,
  selectedCompletion,
} from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, insertNewlineAndIndent } from "@codemirror/commands";
import { search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import {
  drawSelection,
  EditorView,
  keymap,
  lineNumbers,
  placeholder,
  tooltips,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import { getCM, Vim, vim } from "@replit/codemirror-vim";
import { declaredInfo, declaredTypeHtml, decoratorInfo } from "../completion/docs";
import {
  allowedCategoriesAt,
  boundCompletions,
  declaredNameCompletions,
  decoratorCompletions,
  type ExprCategories,
  type ExprCategory,
  type ExprCompletion,
  exprTriggerAt,
  isInterpreterKnown,
  memberBaseAt,
  typeVariableCompletions,
} from "../completion/expressions";
import { isVisibleAnchor } from "../completion/placement";
import { buildDocPopupContent, DocPopup, renderCategoryTag, renderSignature } from "../completion/render";
import { numbatDocumentInlays, numbatReplHoleHint, refreshNumbatInlays } from "../evaluation/inlay";
import { type HoverMiss, type HoverOutcome, type HoverPending, numbatHover } from "../hover/hover";
import { type HoverSymbol, hoverSymbolAt } from "../hover/parse";
import { type FactsHost, WANT_FIELDS, WANT_INFO, WANT_SIGNATURE } from "../interpreter/facts";
import type SymbatPlugin from "../main";
import { numbatReplHighlight } from "../syntax/highlight";
import { numbatLanguage } from "../syntax/language";
import { COMPLETION_DWELL_MS } from "../tuning";
import { unicodePrefixAt } from "../unicode/codes";
import { listUnicodeCompletions } from "../unicode/expand";
import { numbatUnicodeInput } from "../unicode/input";
import { fuzzyFilter } from "./fuzzy";
import { DEFAULT_INDENT_WIDTH, numbatIndentKeymap, numbatIndentUnit } from "./indent";
import { type VimMode, vimModeFrom, vimModeOf } from "./vim-mode";

/**
 * The `userEvent` tagged on programmatic value changes (recall, clear) so the update listener can
 * tell them apart from the user's own edits.
 */
const SET_INPUT_EVENT = "numbat.set";

/** What the documentation popup asks about a completion: the body, and the type line above it. */
const WANT_DWELL = WANT_INFO | WANT_SIGNATURE;

/** Source of {@link NumbatInput.completerClass}, so every editor's popup is separately findable. */
let completerSeq = 0;

// THE HOST CONTRACT
// ================================================================================================

/**
 * What a host can say about a hovered symbol: the card, why there is none, or the lookup that would
 * produce one.
 *
 * The last two arms are already {@link HoverOutcome}s, so a host's answer passes straight through
 * the editor to the driver. That is deliberate: waiting for an answer and asking again is the same
 * policy wherever the hover fires, and it lives in hover/hover.ts for all of them (see the note
 * there on why the retry is not each surface's own).
 */
export type HoverCard = { dom: HTMLElement; } | HoverMiss | HoverPending;

/**
 * The events a consumer handles for its Numbat input, and the facts layer it answers from. Only
 * `submit`, `exprCompletions` and {@link FactsHost}'s two methods are required; the rest are the
 * REPL's, and a surface without a history or a log simply omits them.
 *
 * **Extending `FactsHost` is what took the interpreter out of this contract.** Three members used
 * to sit here — `completionSignature`, `completionInfo` and `memberFields` — and each of them was a
 * synchronous question a surface answered by calling into a wasm handle while the user waited, on
 * the typing path, once per visible row. They are one batched fill and one map read now, and the
 * three implementations differ only in which scope they name.
 */
export interface NumbatInputHost extends FactsHost {
  /** Accept the current text — evaluate it (REPL) or commit it (a property). */
  submit(value: string): void;

  /** Recall an older history entry (Arrow Up on the first line). */
  recallOlder?(): void;

  /** Recall a newer history entry (Arrow Down on the last line). */
  recallNewer?(): void;

  /**
   * The user edited the input (a programmatic set does not count). The REPL uses it to drop an
   * in-progress arrow-key recall; the property field re-evaluates.
   */
  changed?(): void;

  /** The input lost focus. */
  blurred?(): void;

  /**
   * The caret moved to a new 0-indexed line. Only a `.nbt` file uses it, to report its caret to
   * the scope inspector — a custom view carries no `editorInfoField`, so the plugin's own editor
   * listener cannot see it.
   */
  caretMoved?(line: number): void;

  /** Whether the on-screen soft keyboard is up (so Enter inserts a newline). */
  softKeyboardUp?(): boolean;

  /** The current input history, oldest-first. */
  history?(): readonly string[];

  /**
   * The vault path of the file being edited, in `document` mode — so a file that is part of the
   * user prelude evaluates against the prelude *before* it rather than one that already defines
   * everything in it. `null` when unknown.
   */
  filePath?(): string | null;

  /** Ctrl+L: scroll the visible log off-screen, shell-style (keeps scrollback). */
  clearScreen?(): void;

  /**
   * Categorized expression completions for `query`, from whichever scope this surface's cursor is
   * in: `enabled` is the user's category toggles, `allowed` restricts to what the cursor position
   * accepts (e.g. types/dimensions/units after a `:`), or is null to accept all.
   *
   * Asynchronous because enumerating a scope's names is a request now, where it used to be a call
   * into a handle the surface was holding. The one consumer is already an `async` completion
   * source, so the wait has somewhere to go.
   */
  exprCompletions(
    query: string,
    enabled: ExprCategories,
    allowed: ReadonlySet<ExprCategory> | null,
  ): Promise<ExprCompletion[]>;

  /**
   * The hover card for `symbol` (see hover/content.ts). A surface that omits it simply does not
   * hover; no card carries a go-to-definition here, since neither the REPL session nor a property
   * field has a note position to jump *from*.
   */
  hoverCard?(symbol: HoverSymbol): HoverCard;

  /**
   * Vim's ex-mode command line opened or closed. Only the REPL uses it, to put its command line on
   * the prompt's row instead of below it; a surface that omits it pays nothing, since the watcher
   * is only installed for a host that asks.
   */
  vimPanelChanged?(open: boolean): void;

  /**
   * Vim's mode changed, or Vim was switched off (`null`). Only the `.nbt` file editor uses it, to
   * light up its mobile visual-block button while that mode is live; as above, the watcher behind
   * it is only installed for a host that asks.
   */
  vimModeChanged?(mode: VimMode | null): void;
}

/** How one consumer wants its input to behave. */
export interface NumbatInputOptions {
  /** Numbat syntax highlighting as you type. */
  highlight: boolean;

  /** Obsidian's Vim key bindings. */
  vimMode: boolean;

  /** The incomplete-expression (typed-hole) hint at the end of the input. */
  inlayHoles: boolean;

  /** The hover card on a symbol (mouse or caret dwell), when the host can build one. */
  hover: boolean;

  /** Ghost text for an empty input. */
  placeholder: string;

  /**
   * One line only: newlines are refused, so Enter always means "accept". A YAML property value
   * cannot contain one, and Shift-Enter would silently produce a value the frontmatter could not
   * hold.
   */
  singleLine?: boolean;

  /**
   * The input holds one *expression*, not a statement — a Numbat-typed property's value, which
   * commits a value rather than a definition. Decorators are then neither completed nor carded on
   * hover: there is nothing below an `@` for one to annotate. The REPL and a `.nbt` document both
   * evaluate statements, so neither sets it. Separate from {@link singleLine}, which is about what
   * YAML can hold rather than about what Numbat will parse.
   */
  expressionOnly?: boolean;

  /**
   * A whole Numbat document rather than one expression (a `.nbt` file). Enter inserts a newline
   * and there is nothing to submit to, find/replace is available (Obsidian's own does not reach
   * a custom view), and the inlay hints cover every line instead of just the last one's typed
   * hole.
   */
  document?: boolean;

  /**
   * A line-number gutter. Follows Obsidian's own "Show line number" editor setting, so a Numbat
   * file looks like every other editor in the app; meaningless for a one-expression input, which
   * never sets it.
   */
  lineNumbers?: boolean;

  /**
   * Spaces one Tab inserts, in {@link document} mode only. A one-expression input leaves Tab to
   * the browser, which is how you move focus out of a panel widget — and leading spaces would
   * corrupt a YAML property value besides.
   */
  indentWidth?: number;
}

/** True when the primary caret sits on the document's first line. */
function caretOnFirstLine(state: EditorState): boolean {
  return state.doc.lineAt(state.selection.main.from).number === 1;
}

/** True when the primary caret sits on the document's last line. */
function caretOnLastLine(state: EditorState): boolean {
  return state.doc.lineAt(state.selection.main.to).number === state.doc.lines;
}

/**
 * A REPL completion. At most one of the extra fields is set, tagging the row's kind for styling:
 * `numbatGlyph` (a `\code` glyph gutter) or `numbatCategory` (an expression completion's category
 * tag) — see the autocompletion config.
 */
interface ReplCompletion extends Completion {
  /** The Unicode glyph a `\code` completion expands to, shown in a gutter. */
  numbatGlyph?: string;

  /** An expression completion's category, shown as a trailing tag. */
  numbatCategory?: ExprCategory;

  /** The inline `type()` signature HTML, on expression completions that have one. */
  numbatSignature?: string;

  /**
   * A ready-made description for a row the interpreter cannot be asked about — a decorator, which
   * no context has ever heard of.
   */
  numbatDoc?: string;

  /**
   * What a locally-declared row's card says — a parameter or a `where`/`and` local, described by
   * its own declaration rather than by the interpreter.
   */
  numbatDeclared?: ExprCompletion["declared"];
}

/**
 * The inline signature for a row the interpreter cannot type: the declaration's own annotation on
 * a parameter or local, and nothing at all for a decorator.
 */
function declaredSignature(completion: ExprCompletion): string | undefined {
  const type = completion.declared?.type;
  return type === undefined || type === null ? undefined : declaredTypeHtml(type);
}

/**
 * How accepting `completion` writes it, or `undefined` to insert its name as usual. A decorator
 * writes the punctuation its grammar requires and drops the caret where the argument goes.
 */
function applyOf(completion: ExprCompletion): Completion["apply"] {
  const { applied } = completion;
  if (applied === undefined) {
    return undefined;
  }

  return (view, _completion, from, to) => {
    view.dispatch({
      changes: { from, to, insert: applied.text },
      selection: { anchor: from + applied.caret },
    });
  };
}

// COMPLETION
// ================================================================================================

/**
 * The REPL completer: one source serving both completions the old native popover did. The `\code`
 * completer wins when the caret sits in a code; otherwise, when the whole input opens with the
 * history leader, previous inputs are offered (fuzzy-filtered by the text after the leader).
 * Results are pre-filtered, so `filter: false` shows them as-is.
 *
 * `admitsStatements` is false for an input holding one expression (a property value), which cannot
 * take a decorator — see the `expressionOnly` option.
 *
 * **Asynchronous, and the two branches that need to be.** CodeMirror lets a source return a
 * promise, which is what lets the signatures on the rows be *asked for* rather than read out of a
 * handle: one batched fill per keystroke instead of one interpreter call per visible row. The
 * `\code` and history branches await nothing and simply resolve a tick later. After every await the
 * context is re-checked for `aborted`. The reader typing on is what supersedes this query, and
 * building rows for text they have moved past is work nobody will see.
 */
function numbatCompletionSource(
  plugin: SymbatPlugin,
  host: NumbatInputHost,
  admitsStatements: boolean,
): CompletionSource {
  return async (context): Promise<CompletionResult | null> => {
    const { settings } = plugin;

    // Unicode `\code` completion, when the caret is inside a code.
    if (settings.unicodeExpansion && settings.unicodeLeader !== "") {
      const before = context.state.sliceDoc(0, context.pos);
      const prefix = unicodePrefixAt(before, settings.unicodeLeader);
      if (prefix !== null) {
        const from = context.pos - settings.unicodeLeader.length - prefix.length;

        // `numbatGlyph` drives the glyph gutter (see the autocompletion config); the label is the
        // `\code`, and selecting inserts the glyph.
        const options: ReplCompletion[] = listUnicodeCompletions(prefix).map((code) => ({
          label: `${settings.unicodeLeader}${code.name}`,
          apply: code.replacement,
          numbatGlyph: code.replacement,
        }));

        return { from, to: context.pos, options, filter: false };
      }
    }

    // When the input opens with the history leader, offer past inputs. This is checked before
    // expression completion so the leader wins (the "disambiguated with the leaders" rule); the
    // `\code` completer above already had priority.
    if (host.history !== undefined && settings.historyCompletion && settings.historyLeader !== "") {
      const whole = context.state.doc.toString();
      if (whole.startsWith(settings.historyLeader)) {
        // Trim a leading space so `?: foo` filters the same as `?:foo`.
        const query = whole.slice(settings.historyLeader.length).trimStart();
        const past = [...host.history()].reverse();
        const options: Completion[] = fuzzyFilter(past, query).map((entry) => ({
          label: entry,
          apply: entry, // selecting fills the whole input (from 0 to end)
        }));

        return { from: 0, to: whole.length, options, filter: false };
      }
    }

    // Otherwise, expression completion: identifiers/operators/types, two characters into a word or
    // straight after `.`/`:`/a generic's `<`/a declaration's `->`. The host classifies against the
    // live session context, so REPL-defined names complete too.
    if (
      settings.exprCompletion
      && (settings.completeIdentifiers || settings.completeKeywords || settings.completeUnits
        || settings.completeDimensions || settings.completeTypes)
    ) {
      const before = context.state.sliceDoc(0, context.pos);
      const trigger = exprTriggerAt(before);
      if (trigger !== null) {
        const from = context.pos - trigger.replaceLength;

        // Member position wins outright: after a `.` every engine candidate is a name that cannot
        // legally appear there. A base that is not a struct falls through to the ordinary behavior.
        const base = settings.completeIdentifiers ? memberBaseAt(before.slice(0, from)) : null;
        if (base !== null) {
          const fields = await memberCompletions(host, base, trigger.query);
          if (context.aborted) {
            return null;
          }
          if (fields !== null) {
            return { from, to: context.pos, options: fields, filter: false };
          }
        }

        // A `:`/`<`/`->` position offers types/dimensions/units (narrowed by syntax); the host
        // classifies against the live session context and the user's toggles.
        const enabled = {
          identifiers: settings.completeIdentifiers,
          keywords: settings.completeKeywords,
          units: settings.completeUnits,
          dimensions: settings.completeDimensions,
          types: settings.completeTypes,
        };
        const beforeAnchor = before.slice(0, from);

        // A type-parameter bound position (`fn foo<D: `) admits exactly one name — `Dim` — and a
        // decorator position (`@`) a closed set of its own, so both bypass the engine (whose
        // candidates are all parse errors in either place); otherwise what the enclosing
        // declaration itself binds — its type variables at a type position, its parameters and
        // `where`/`and` locals in a value one — completes ahead of the engine's candidates, none of
        // which it knows.
        let completions = boundCompletions(beforeAnchor, trigger.query, enabled)
          ?? decoratorCompletions(beforeAnchor, trigger.query, enabled, admitsStatements);
        if (completions === null) {
          const allowed = allowedCategoriesAt(beforeAnchor);
          const local = [
            ...typeVariableCompletions(beforeAnchor, trigger.query, enabled, allowed),
            ...declaredNameCompletions(beforeAnchor, trigger.query, enabled, allowed),
          ];
          const injected = new Set(local.map((completion) => completion.name));
          completions = [
            ...local,
            ...(await host.exprCompletions(trigger.query, enabled, allowed))
              .filter((c) => !injected.has(c.name)),
          ];
        }

        // A row the interpreter has never heard of is neither typed nor described by it — a
        // decorator has no runtime existence, and a parameter would be answered for by whatever
        // outer binding shares its name. Their card, their signature and their inserted text all
        // come from the completer's own tables instead.
        //
        // The rest are asked about in one batch, and only for their signature: filling what a card
        // wants would run an *evaluation* per row (interpreter/facts.ts's mask), which for a
        // hundred-row popover on every keystroke is the cost this layer exists to remove. No cap on
        // the batch, deliberately — the list is already prefix-filtered, and every one of these
        // names was answered for individually before this commit, so one request for all of them is
        // strictly less work than what it replaces.
        await host.facts(
          completions.filter((completion) => isInterpreterKnown(completion.category))
            .map((completion) => completion.name),
          WANT_SIGNATURE,
        );
        if (context.aborted) {
          return null;
        }

        const options: ReplCompletion[] = completions.map((completion) => ({
          label: completion.name,
          numbatCategory: completion.category,
          numbatSignature: isInterpreterKnown(completion.category)
            ? host.knownFacts(completion.name, WANT_SIGNATURE)?.signature ?? undefined
            : declaredSignature(completion),
          numbatDoc: completion.doc,
          numbatDeclared: completion.declared,
          apply: applyOf(completion),
        }));
        if (options.length === 0) {
          return null;
        }

        // No `filter: false`: the source is recomputed on each keystroke (candidates are
        // re-fetched, prefix-filtered, per query), and CM scores what remains.
        return { from, to: context.pos, options };
      }
    }

    return null;
  };
}

/**
 * The member rows for `base.`, filtered by what has been typed after the dot, or `null` when the
 * base is not a struct, or is not known to be one yet, which reads the same and is corrected on the
 * next keystroke.
 *
 * Two fills rather than one, and they cannot be merged: what the fields *are* is a fact about the
 * base, and their signatures are facts about names that cannot even be spelled until the first
 * answer arrives. Both are batched, so a struct of twenty fields costs two round trips rather than
 * the twenty-one this used to be.
 */
async function memberCompletions(
  host: NumbatInputHost,
  base: string,
  query: string,
): Promise<ReplCompletion[] | null> {
  await host.facts([base], WANT_FIELDS);

  const lower = query.toLowerCase();
  const fields = (host.knownFacts(base, WANT_FIELDS)?.fields ?? [])
    .filter((field) => field.toLowerCase().startsWith(lower));
  if (fields.length === 0) {
    return null;
  }

  await host.facts(fields.map((field) => `${base}.${field}`), WANT_SIGNATURE);

  return fields.map((field): ReplCompletion => ({
    label: field,
    numbatCategory: "field",
    numbatSignature: host.knownFacts(`${base}.${field}`, WANT_SIGNATURE)?.signature ?? undefined,
  }));
}

/**
 * Report whether `@replit/codemirror-vim`'s ex-mode panel is open, so a host can restyle around it.
 *
 * The CSS used to ask this question itself, with `.numbat-repl-input-row:has(.cm-vim-panel)` — but
 * `:has` invalidates broadly enough that Obsidian's plugin review flags it, and the prompt rule
 * needs the class on the *row*, which no descendant selector can reach from the editor anyway.
 *
 * The DOM is read in a measure phase rather than straight out of `update`, because the panel's
 * element is written by the vim extension's own view plugin and the order two plugins update in is
 * not something this one should depend on. `read` runs after every plugin has had its turn.
 */
function vimPanelWatcher(host: NumbatInputHost): ViewPlugin<{ update(update: ViewUpdate): void; }> {
  return ViewPlugin.define((view) => {
    let open = false;

    const check = (dom: HTMLElement): void => {
      const nowOpen = dom.querySelector(".cm-vim-panel") !== null;
      if (nowOpen !== open) {
        open = nowOpen;
        host.vimPanelChanged?.(open);
      }
    };

    check(view.dom);
    return {
      update: (update: ViewUpdate) => {
        update.view.requestMeasure({ read: (measured) => check(measured.dom) });
      },
    };
  });
}

/**
 * Report Vim's current mode to a host, so it can show what mode the editor is in.
 *
 * `vim-mode-change` is a documented event of the CM5 vim API, and the only signal that catches
 * *every* mode change — several of them (leaving insert with the caret at column 0, for one) move
 * nothing and so produce no transaction to watch for.
 *
 * The subscription has to follow the editor's `cm` object rather than being made once: that object
 * is created by the vim extension when it loads and deleted when it unloads, which is exactly what
 * toggling Vim in Obsidian's settings does through the vim compartment. So each update re-reads it,
 * re-subscribing when it has been replaced and reporting `null` once it is gone.
 */
function vimModeWatcher(host: NumbatInputHost): ViewPlugin<{ update(): void; destroy(): void; }> {
  return ViewPlugin.define((view) => {
    /** The `cm` currently subscribed to, so a replaced one can be noticed and unsubscribed. */
    let attached: ReturnType<typeof getCM> = null;

    /** The last mode reported, so an event that does not change it stays silent. */
    let reported: VimMode | null = null;

    const report = (mode: VimMode | null): void => {
      if (mode !== reported) {
        reported = mode;
        host.vimModeChanged?.(mode);
      }
    };

    const onModeChange = (event: unknown): void => report(vimModeFrom(event as { mode?: string; subMode?: string; }));

    const sync = (): void => {
      const cm = getCM(view);
      if (cm === attached) {
        return;
      }

      attached?.off("vim-mode-change", onModeChange);
      attached = cm;
      if (cm === null) {
        report(null); // Vim was switched off
        return;
      }

      // No event fires for the mode already in force, so read it off the state directly.
      cm.on("vim-mode-change", onModeChange);
      report(vimModeOf(cm.state.vim));
    };

    sync();
    return {
      update: () => sync(),
      destroy: () => attached?.off("vim-mode-change", onModeChange),
    };
  });
}

// THE INPUT EDITOR
// ================================================================================================

/**
 * The CodeMirror 6 input for the REPL. Owns the editor and its extensions; the view drives it
 * through the methods below and receives events via {@link NumbatInputHost}.
 */
export class NumbatInput {
  /** The CodeMirror editor this wraps. */
  private readonly view: EditorView;

  /** Read live for the settings the extensions consult. */
  private readonly plugin: SymbatPlugin;

  /** Holds the (optional) syntax-highlighting extension so it can be toggled live. */
  private readonly highlightCompartment = new Compartment();

  /** Holds the (optional) Vim extension so the mode can be toggled live. */
  private readonly vimCompartment = new Compartment();

  /** Holds the (optional) incomplete-expression inlay hint so it can toggle live. */
  private readonly inlayCompartment = new Compartment();

  /** Holds the (optional) hover extension; rebuilt to pick up a changed delay. */
  private readonly hoverCompartment = new Compartment();

  /** Holds the (optional) line-number gutter, so Obsidian's setting applies live. */
  private readonly gutterCompartment = new Compartment();

  /** Holds the document's indent unit, so a changed indent width applies live. */
  private readonly indentCompartment = new Compartment();

  /**
   * Holds the editable flag, so an input can be closed off while there is nothing behind it to
   * answer. See {@link setEditable}.
   */
  private readonly editableCompartment = new Compartment();

  /**
   * The ghost text for an empty input, compartmentalized so a host can withdraw it. See
   * {@link setPlaceholder}.
   */
  private readonly placeholderCompartment = new Compartment();

  /** Holds the tooltip's parent, which has to follow the editor from one window to another. */
  private readonly tooltipCompartment = new Compartment();

  /** Stops watching for the editor being moved to another window. */
  private readonly unwatchWindow: () => void;

  /** The host, for documentation lookups on the dwell popup. */
  private readonly host: NumbatInputHost;

  /**
   * Whether this editor holds a whole Numbat document (see the `document` option), which changes
   * which inlay-hint extension the compartment carries.
   */
  private readonly documentMode: boolean;

  /**
   * Whether this editor holds one expression rather than a statement (see the `expressionOnly`
   * option), which decides whether a decorator can be written — and so completed or hovered — in
   * it.
   */
  private readonly expressionOnly: boolean;

  /**
   * A class unique to this editor, put on its completion popup so {@link showDwellPopup} can find
   * that popup and no other.
   *
   * The popups are children of the `body` rather than descendants of the editor (see the
   * `tooltips` call in the extensions below), so a bare `.cm-tooltip-autocomplete` query is
   * document-wide: with a REPL open beside an NBT file there are two editors that could answer it,
   * and the first one in the body wins regardless of which is asking.
   */
  private readonly completerClass = `numbat-completer-${++completerSeq}`;

  /**
   * The shared floating documentation popup, its dwell timer, and the completion it is (or will
   * be) showing — so re-selecting the same row does not re-arm it.
   */
  private readonly docPopup = new DocPopup();

  /** The pending dwell before the documentation popup opens. */
  private dwellTimer: number | null = null;

  /**
   * The completion the popup is showing or about to show, so re-selecting the same row does not
   * re-arm the dwell.
   */
  private dwellLabel: string | null = null;

  /**
   * Room (px) to keep clear below the caret when scrolling it into view, for a control floating
   * over the editor's bottom edge. `0` unless a host sets it — see
   * {@link setScrollBottomMargin}.
   */
  private scrollBottomMargin = 0;

  /**
   * Build the editor and mount it under `parent`. `options` decides which optional extensions are
   * installed; each lives in its own compartment so a settings change can reconfigure it without
   * rebuilding the editor.
   */
  constructor(
    parent: HTMLElement,
    plugin: SymbatPlugin,
    host: NumbatInputHost,
    options: NumbatInputOptions,
  ) {
    const { highlight, vimMode, inlayHoles, hover, singleLine = false, document: documentMode = false } = options;
    const expressionOnly = options.expressionOnly ?? false;
    this.plugin = plugin;
    this.host = host;
    this.documentMode = documentMode;
    this.expressionOnly = expressionOnly;

    // Enter/Shift-Enter/arrows. Sits below the completion keymap (so an open popup owns
    // Enter/arrows) and below Vim (so Vim owns normal-mode keys), but above the default keymap (so
    // Enter submits rather than inserting a newline). See the precedence ordering in the extensions
    // list below.
    const submitKeymap = keymap.of([
      {
        key: "Enter",
        run: (view) => {
          if (!singleLine && (host.softKeyboardUp?.() ?? false)) {
            return false; // let the newline be inserted (mobile: submit via button)
          }
          host.submit(view.state.doc.toString());
          return true;
        },
      },
      {
        key: "Shift-Enter",
        run: (view) => singleLine ? true : insertNewlineAndIndent(view),
      },
      {
        key: "ArrowUp",
        run: (view) => {
          if (host.recallOlder === undefined || !caretOnFirstLine(view.state)) {
            return false;
          }
          host.recallOlder();
          return true;
        },
      },
      {
        key: "ArrowDown",
        run: (view) => {
          if (host.recallNewer === undefined || !caretOnLastLine(view.state)) {
            return false;
          }
          host.recallNewer();
          return true;
        },
      },
    ]);

    // Completion popup keys: Enter/arrows/Escape (built in) plus Tab (accept) and Ctrl-N/Ctrl-P
    // (move), matching the old completer. Each is a no-op when the popup is closed, so the keys
    // fall through to submit/recall/editing.
    const completionKeys = keymap.of([
      { key: "Tab", run: acceptCompletion },
      { key: "Ctrl-n", run: moveCompletionSelection(true) },
      { key: "Ctrl-p", run: moveCompletionSelection(false) },
      ...completionKeymap,
    ]);

    // Ctrl+L clears the screen, shell-style (scrolls the log off-screen, keeping scrollback).
    // Highest precedence and above Vim so it works in any mode.
    const clearKeymap = keymap.of([{
      key: "Ctrl-l",
      run: () => {
        if (host.clearScreen === undefined) {
          return false;
        }
        host.clearScreen();
        return true;
      },
    }]);

    // One line only: refuse any change that would introduce a newline, however it arrives — a
    // pasted multi-line value would otherwise become YAML the frontmatter cannot hold.
    const singleLineFilter = EditorState.transactionFilter.of((tr) => tr.docChanged && tr.newDoc.lines > 1 ? [] : tr);

    this.view = new EditorView({
      parent,

      // Stated rather than left to CodeMirror, which finds it by walking up from `parent` and
      // falls back to the main document when that is not attached to anything yet.
      root: parent.doc,
      extensions: [
        ...(singleLine ? [singleLineFilter] : []),
        Prec.highest(clearKeymap),

        // Vim next (highest), per the library's contract: it intercepts keys it maps and passes the
        // rest through, so in insert mode Enter/arrows/Tab still reach the keymaps below.
        // Compartmentalized so it can toggle live.
        Prec.highest(this.vimCompartment.of(vimMode ? vim() : [])),

        // Installed only for a host that asks, so the property field and the `.nbt` editor schedule
        // no measurements for a panel they do not restyle.
        ...(host.vimPanelChanged === undefined ? [] : [vimPanelWatcher(host)]),
        ...(host.vimModeChanged === undefined ? [] : [vimModeWatcher(host)]),

        // Keep the caret clear of whatever a host floats over the editor's bottom edge. The facet
        // takes a function, so the live field is read at scroll time and no reconfiguration is
        // needed when the margin moves.
        EditorView.scrollMargins.of(() => ({ bottom: this.scrollBottomMargin })),
        numbatLanguage,
        this.editableCompartment.of([]),
        this.gutterCompartment.of(options.lineNumbers === true ? lineNumbers() : []),
        this.highlightCompartment.of(highlight ? numbatReplHighlight : []),

        // The incomplete-expression (typed-hole) inlay hint at the end of the input;
        // compartmentalized so the inlay settings can toggle it live.
        this.inlayCompartment.of(inlayHoles ? this.inlayExtension() : []),

        // The hover card, on the same terms as everywhere else — and standing aside for this
        // input's own completion popup rather than the editor's completer.
        this.hoverCompartment.of(hover ? this.hoverExtension() : []),
        history(),

        // CodeMirror draws the selection and the caret itself, rather than leaving them to the
        // browser. Vim requires it: in normal and visual modes the vim extension forces the
        // *native* selection transparent (it expects a drawn one), and the browser can only ever
        // show a single range anyway — so blockwise visual, which is several ranges, has nothing to
        // render without this. It is also what Obsidian's own editors use, so one implementation
        // now covers every surface and can be themed in one place.
        drawSelection(),
        EditorView.lineWrapping,

        // Render the completion popup on the `body` of the editor's window (like the dwell popup
        // and Obsidian's own suggesters) so it is not clipped by, or painted under, the main
        // editor when it overflows the narrow sidebar. {@link moveToWindow} keeps it to that
        // window.
        this.tooltipCompartment.of(tooltips({ parent: parent.doc.body })),
        this.placeholderCompartment.of(placeholder(options.placeholder)),
        autocompletion({
          override: [numbatCompletionSource(plugin, host, !expressionOnly)],

          // A scoped class on the popup, so its z-index/width can be styled without touching any
          // other CodeMirror tooltip, plus `completerClass`, unique to this editor, so its dwell
          // card can find it among however many completion popups the body is holding.
          tooltipClass: () => `numbat-repl-completions ${this.completerClass}`,

          // The REPL input sits at the bottom of the panel, above the on-screen keyboard on mobile,
          // so prefer the popup above the cursor — below would be hidden by the keyboard.
          aboveCursor: true,

          // Tag each option's row for styling: a glyph gutter on `\code` rows, a category tag on
          // expression rows, and monospace history rows — so the popup matches the editor's
          // completers.
          optionClass: (completion) => {
            const repl = completion as ReplCompletion;
            if (repl.numbatGlyph != null) {
              return "numbat-repl-code-completion";
            }
            if (repl.numbatCategory != null) {
              return "numbat-repl-expr-completion";
            }
            return "numbat-repl-history-completion";
          },

          // No type icons; the glyph gutter (below) is our leading column instead.
          icons: false,
          addToOptions: [
            {
              position: 20,
              render: (completion) => {
                const glyph = (completion as ReplCompletion).numbatGlyph;
                return glyph == null ? null : createSpan({ cls: "numbat-unicode-suggestion-glyph", text: glyph });
              },
            },
            {
              // The muted `type()` signature, between the label (50) and the tag (80).
              position: 60,
              render: (completion) => {
                const signature = (completion as ReplCompletion).numbatSignature;
                return signature == null ? null : renderSignature(signature);
              },
            },
            {
              // A muted category tag trailing each expression completion.
              position: 80,
              render: (completion) => {
                const category = (completion as ReplCompletion).numbatCategory;
                return category == null ? null : renderCategoryTag(category);
              },
            },
          ],
        }),

        // `\code` → glyph as you type; fence-free (the whole input is Numbat).
        numbatUnicodeInput(plugin, false),

        // Find/replace, for a document only: Obsidian's own Ctrl+F is bound to the Markdown editor
        // and never reaches a custom view, so without this a `.nbt` file would be the one place in
        // the app you cannot search.
        ...(documentMode ? [search({ top: true }), Prec.high(keymap.of(searchKeymap))] : []),

        // Below Vim; among these: completion popup keys, then submit/recall, then editing.
        Prec.high(completionKeys),

        // A document has nothing to submit to, so Enter falls through to the default keymap's
        // newline; the recall keys go with it (the host offers no history). What a document gets
        // instead is Tab: it holds a whole Numbat program, so Tab indents rather than moving focus
        // out of the editor. Below `completionKeys`, so an open completer still owns the key.
        ...(documentMode
          ? [
            this.indentCompartment.of(numbatIndentUnit(options.indentWidth ?? DEFAULT_INDENT_WIDTH)),
            numbatIndentKeymap,
          ]
          : [submitKeymap]),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.domEventHandlers({
          blur: () => {
            host.blurred?.();
            return false;
          },
        }),

        // Numbat is code, not prose: no autocapitalize/-correct/spellcheck.
        EditorView.contentAttributes.of({
          spellcheck: "false",
          autocapitalize: "off",
          autocorrect: "off",
          "aria-label": documentMode ? "Numbat file" : "Numbat expression",
        }),

        // A user edit invalidates any in-progress arrow-key recall; a programmatic set
        // (recall/clear, tagged SET_INPUT_EVENT) does not.
        EditorView.updateListener.of((update) => {
          if (
            update.docChanged
            && !update.transactions.every((tr) => tr.isUserEvent(SET_INPUT_EVENT))
          ) {
            host.changed?.();
          }
          if (host.caretMoved !== undefined && (update.selectionSet || update.docChanged)) {
            host.caretMoved(update.state.doc.lineAt(update.state.selection.main.head).number - 1);
          }

          // Drive the documentation dwell popup off the completion selection.
          this.trackCompletionDwell(update.state);
        }),
      ],
    });

    // Watched on the parent. `onWindowMigrated` works by adding a class to the element it watches,
    // and CodeMirror rewrites its own element's class attribute, which would silently end the
    // watch.
    this.unwatchWindow = parent.onWindowMigrated((win) => this.moveToWindow(win));
  }

  /**
   * Follow the editor into another window, when its pane is popped out or its sidebar is given a
   * window of its own (see {@link DocPopup}). CodeMirror's styles have to be mounted again there,
   * because Obsidian copies every stylesheet across except those, and the editor's popups have to
   * open there.
   */
  private moveToWindow(win: Window): void {
    this.docPopup.hide();
    this.view.setRoot(win.document);
    this.view.dispatch({
      effects: this.tooltipCompartment.reconfigure(tooltips({ parent: win.document.body })),
    });
  }

  /**
   * Watch the completion selection and, once it has settled on an expression completion for {@link
   * COMPLETION_DWELL_MS}, show its documentation popup above the completer. `\code`/history rows
   * (no `numbatCategory`) are ignored; a selection change or the popup closing hides it and re-arms
   * the timer. Public CM6 API only.
   */
  private trackCompletionDwell(state: EditorState): void {
    const active = completionStatus(state) === "active";

    // `Completion` is assignable to `ReplCompletion` (its extra fields are optional), so this needs
    // no cast — and a cast would be flagged as redundant.
    const selected: ReplCompletion | null = active ? selectedCompletion(state) : null;
    const label = selected?.numbatCategory != null ? selected.label : null;
    if (label === this.dwellLabel) {
      return; // no change (or still the same row) — leave the timer/popup as-is
    }

    this.dwellLabel = label;
    this.docPopup.hide();
    if (this.dwellTimer !== null) {
      window.clearTimeout(this.dwellTimer);
      this.dwellTimer = null;
    }

    if (label !== null) {
      const row = selected;

      // Start the lookup *with* the timer rather than after it. The scope is warm as the completion
      // source that produced this row used it a moment ago, so this is one batch of one name, and
      // it is what keeps the popup from appearing a round trip after the dwell it already waited
      // for. A row carrying its own card needs nothing asked (see below).
      if (row?.numbatDoc === undefined && row?.numbatDeclared === undefined) {
        void this.host.facts([label], WANT_DWELL);
      }

      this.dwellTimer = window.setTimeout(() => this.showDwellPopup(label, row), COMPLETION_DWELL_MS);
    }
  }

  /**
   * Show the documentation popup for the dwelt-on completion, above the completer.
   *
   * A dwell is the reader having *stopped*, so unlike the rows themselves there is no next
   * keystroke to be re-rendered on: a name the facts layer cannot answer for yet has to be asked
   * about and come back here. It comes back at most once — `retried` — because a fill that produced
   * nothing at all will produce nothing again, and a popup that re-asks forever is a worse failure
   * than a popup that does not appear.
   */
  private showDwellPopup(label: string, row: ReplCompletion | null, retried = false): void {
    // The handle belongs to the timer that called this; a retry arrives on a promise and must not
    // forget a timer some later row has since armed.
    if (!retried) {
      this.dwellTimer = null;
    }

    // A row carrying its own card is one the interpreter cannot answer for: a decorator, or a name
    // the enclosing declaration binds, whose type and owner only its own source states.
    const doc = row?.numbatDoc;
    const declared = row?.numbatDeclared;

    const known = doc !== undefined || declared !== undefined
      ? undefined
      : this.host.knownFacts(label, WANT_DWELL);
    if (doc === undefined && declared === undefined && known === undefined) {
      if (retried) {
        return;
      }

      void this.host.facts([label], WANT_DWELL).then(() => {
        // Still the row being dwelt on: the reader may have arrowed on, or dismissed the popover
        // altogether, while the answer was on its way.
        if (this.dwellLabel === label) {
          this.showDwellPopup(label, row, true);
        }
      });
      return;
    }

    const info = doc !== undefined
      ? decoratorInfo(label, doc)
      : declared !== undefined
      ? declaredInfo(declared.kind, label, declared.owner)
      : known?.info ?? null;
    if (info === null) {
      return;
    }

    // This editor's own completion popup, by the class only it carries: the popups live under
    // the `body`, so the query has to be qualified to be asking about this editor at all.
    const { doc: ownDocument, win } = this.view.dom;
    const tooltip = ownDocument.querySelector(`.cm-tooltip-autocomplete.${this.completerClass}`);
    if (tooltip === null) {
      return;
    }

    // Found is not the same as visible. CodeMirror does not take a tooltip out of the document when
    // its editor scrolls out of view so the query above answers for a popup the reader cannot see,
    // with a rect good enough to place a card ten thousand pixels above the screen. This is the
    // REPL's version of the staleness `popoverAnchor` refuses in completion/suggest.ts.
    const rect = tooltip.getBoundingClientRect();
    if (!isVisibleAnchor(rect, win.innerHeight)) {
      return;
    }

    // A non-function entry gets a `Type:` field: `type(<name>)` for one the interpreter knows, the
    // declaration's own annotation for one it does not. (A function already carries a `Signature:`
    // line; see formatDocBody.)
    const category = row?.numbatCategory ?? null;
    const typeSignature = declared !== undefined
      ? (declared.type === null ? null : declaredTypeHtml(declared.type))
      : category === "function" || doc !== undefined
      ? null
      : known?.signature ?? null;
    this.docPopup.show({ rect, win }, buildDocPopupContent(info, typeSignature));
  }

  /** The editor's root element, for placement within the input row. */
  get dom(): HTMLElement {
    return this.view.dom;
  }

  /** The current input text. */
  getValue(): string {
    return this.view.state.doc.toString();
  }

  /**
   * Replace the whole input and move the caret to the end. Tagged as a programmatic set so it does
   * not cancel an in-progress recall.
   */
  setValue(value: string): void {
    this.view.dispatch({
      changes: { from: 0, to: this.view.state.doc.length, insert: value },
      selection: { anchor: value.length },
      userEvent: SET_INPUT_EVENT,
    });
  }

  /**
   * Replace the whole document and put the caret at the top — how a file is loaded into a
   * `document`-mode editor, where the end is the wrong place to land.
   */
  setDocument(value: string): void {
    this.view.dispatch({
      changes: { from: 0, to: this.view.state.doc.length, insert: value },
      selection: { anchor: 0 },
      userEvent: SET_INPUT_EVENT,
    });
  }

  /** The caret's 0-indexed line, for a consumer that tracks it. */
  caretLine(): number {
    const { state } = this.view;
    return state.doc.lineAt(state.selection.main.head).number - 1;
  }

  /** Move the caret to a 0-indexed line/column and scroll it into view. */
  setCaret(line: number, ch = 0): void {
    const { doc } = this.view.state;
    const target = doc.line(Math.min(Math.max(line + 1, 1), doc.lines));
    const pos = Math.min(target.from + ch, target.to);
    this.view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
    this.view.focus();
  }

  /**
   * Re-measure, for a consumer whose element was not in the document when the editor was built (a
   * property widget: Obsidian renders the row detached and inserts it afterwards, so the first
   * layout happens against nothing).
   */
  refresh(): void {
    this.view.requestMeasure();
  }

  /** Drop focus, which is what commits a property value. */
  blur(): void {
    this.view.contentDOM.blur();
  }

  /** Put keyboard focus in the editor. */
  focus(): void {
    this.view.focus();
  }

  /**
   * Whether keyboard focus is in the editor _right now_. Asked by a host that is about to hide the
   * editor and wants to know whether to give focus back afterwards: hiding a focused element drops
   * focus to `<body>`, and restoring it unconditionally would take the caret away from wherever
   * the reader actually moved it while they waited.
   */
  hasFocus(): boolean {
    return this.view.hasFocus;
  }

  /**
   * Whether the completion popup is open. A host that tears the editor down when focus leaves it
   * must not do so while the reader is picking a completion: the popup is parented on the `body`,
   * so pressing part of it blurs the editor without the reader having gone anywhere
   * (properties/focus-guard.ts).
   */
  completionOpen(): boolean {
    return completionStatus(this.view.state) === "active";
  }

  /**
   * Close the input off, or open it again.
   *
   * `editable` stops typing and removes the caret, and `readOnly` is what the commands consult, so
   * without it a paste or a Vim `p` still lands. A closed input keeps its content and its scroll
   * position. This is a surface waiting for something, not a surface being reset.
   */
  setEditable(on: boolean): void {
    this.view.dispatch({
      effects: this.editableCompartment.reconfigure(
        on ? [] : [EditorView.editable.of(false), EditorState.readOnly.of(true)],
      ),
    });
  }

  /**
   * Replace the ghost text shown while the input is empty, or withdraw it with `null`.
   *
   * Withdrawing it is not decoration. The placeholder is an _invitation_ and while the interpreter
   * is starting or busy the surface cannot accept one, so leaving it there invites a reader to type
   * into something that will refuse them. The REPL hides the whole editor in those states so just
   * in case we also replace the placeholder.
   */
  setPlaceholder(text: string | null): void {
    this.view.dispatch({
      effects: this.placeholderCompartment.reconfigure(text === null ? [] : placeholder(text)),
    });
  }

  /**
   * Re-measure after the editor has been hidden and shown again. CodeMirror caches the geometry it
   * last saw, and what it last saw inside a `display: none` box is zeroes.
   */
  remeasure(): void {
    this.view.requestMeasure();
  }

  /** Toggle live syntax highlighting without rebuilding the editor. */
  setHighlight(on: boolean): void {
    this.view.dispatch({
      effects: this.highlightCompartment.reconfigure(on ? numbatReplHighlight : []),
    });
  }

  /** Toggle the line-number gutter without rebuilding the editor. */
  setLineNumbers(on: boolean): void {
    this.view.dispatch({
      effects: this.gutterCompartment.reconfigure(on ? lineNumbers() : []),
    });
  }

  /**
   * Apply a new Tab indent width without rebuilding the editor. Document mode only: elsewhere the
   * compartment is not in the configuration and reconfiguring it is simply inert.
   */
  setIndentWidth(width: number): void {
    this.view.dispatch({
      effects: this.indentCompartment.reconfigure(numbatIndentUnit(width)),
    });
  }

  /**
   * Keep `px` of room clear below the caret when the editor scrolls it into view, for a host that
   * floats a control over the editor's bottom edge (the `.nbt` file's mobile key bar). Without it
   * the caret is "in view" the moment it reaches the scroller's edge — underneath the control.
   */
  setScrollBottomMargin(px: number): void {
    this.scrollBottomMargin = px;
  }

  /** Toggle Vim key bindings without rebuilding the editor. */
  setVim(on: boolean): void {
    this.view.dispatch({
      effects: this.vimCompartment.reconfigure(on ? vim() : []),
    });
  }

  /**
   * The hover extension for this input: the symbol under the pointer or the caret, carded by the
   * host against whatever context it evaluates in.
   */
  private hoverExtension() {
    return numbatHover(this.plugin, {
      completerOpen: (view) => completionStatus(view.state) === "active",
      resolve: (view, pos) => this.resolveHover(view, pos),
    });
  }

  /** The card for the symbol at `pos`, or why there is none. */
  private resolveHover(view: EditorView, pos: number): HoverOutcome {
    if (this.host.hoverCard === undefined) {
      return { miss: "nothing to hover here" };
    }

    const line = view.state.doc.lineAt(pos);
    const symbol = hoverSymbolAt(line.text, pos - line.from, { statements: !this.expressionOnly });
    if (symbol === null) {
      return { miss: "nothing to hover at the cursor" };
    }

    // Anything but a card is already an outcome — a miss to report, or a lookup for the driver to
    // wait on and come back from.
    const card = this.host.hoverCard(symbol);
    return "dom" in card
      ? { from: line.from + symbol.from, to: line.from + symbol.to, dom: card.dom }
      : card;
  }

  /** Toggle (or re-read the settings of) the hover card without rebuilding the editor. */
  setHover(on: boolean): void {
    this.view.dispatch({
      effects: this.hoverCompartment.reconfigure(on ? this.hoverExtension() : []),
    });
  }

  /**
   * This editor's inlay hints: every line's result and type for a document, and for an expression
   * just the incomplete-input hole at the end.
   */
  private inlayExtension() {
    return this.documentMode
      ? numbatDocumentInlays(this.plugin, () => this.host.filePath?.() ?? null)
      : numbatReplHoleHint(this.plugin, this.host);
  }

  /**
   * Nudge this editor's inlay hints to recompute, without rebuilding the extension.
   *
   * The document-mode plugin caches by text *and* interpreter generation, so this is what a prelude
   * edit or a rate refresh needs: the key has moved, and this triggers another look. There's
   * nothing for an expression-mode input to do as its hole hint is evaluated live on every build.
   */
  refreshInlays(): void {
    if (this.documentMode) {
      refreshNumbatInlays(this.view);
    }
  }

  /** Toggle the inlay hints without rebuilding the editor. */
  setInlayHoles(on: boolean): void {
    this.view.dispatch({
      effects: this.inlayCompartment.reconfigure(on ? this.inlayExtension() : []),
    });
  }

  /**
   * Leave Vim insert mode (for the mobile Esc button — a soft keyboard has no Esc key). A no-op
   * when Vim is off or already in normal mode.
   */
  exitInsertMode(): void {
    const cm = getCM(this.view);
    if (cm) {
      // `getCM` types `state.vim` as nullable while `exitInsertMode` wants it non-null; the runtime
      // object is the same, so narrow via the param type.
      Vim.exitInsertMode(cm as Parameters<typeof Vim.exitInsertMode>[0]);
    }
  }

  /**
   * Press Escape in Vim, for a mobile key bar. Unlike {@link exitInsertMode} this is the whole key:
   * it leaves insert *and* visual mode, and cancels a half-typed operator or count — which is what
   * a button labeled `Esc` has to do, since a soft keyboard gives no other way to take any of it
   * back. A no-op when Vim is off.
   *
   * `"user"` is the origin the library passes for a real keypress, so a recording macro sees this
   * as one.
   */
  pressEscape(): void {
    const cm = getCM(this.view);
    if (cm === null) {
      return;
    }

    Vim.handleKey(cm, "<Esc>", "user");
  }

  /**
   * Toggle Vim's blockwise-visual mode, for a mobile key bar (a soft keyboard has no `Ctrl-V`).
   *
   * Vim's own `<C-v>` is already the toggle — charwise or linewise visual switches to blockwise,
   * blockwise returns to normal — so this only has to deal with insert mode, where `<C-v>` means
   * "insert the next key literally" instead. Leaving insert first makes the button do the same
   * thing wherever it is pressed. A no-op when Vim is off.
   */
  toggleVisualBlock(): void {
    const cm = getCM(this.view);
    if (cm === null) {
      return;
    }

    if (cm.state.vim?.insertMode === true) {
      Vim.exitInsertMode(cm as Parameters<typeof Vim.exitInsertMode>[0]);
    }

    Vim.handleKey(cm, "<C-v>", "user");
  }

  /** Tear the editor down, along with the dwell timer and the documentation popup. */
  destroy(): void {
    if (this.dwellTimer !== null) {
      window.clearTimeout(this.dwellTimer);
      this.dwellTimer = null;
    }

    // The retry in `showDwellPopup` arrives on a promise, so the timer above does not hold it, and
    // the label is what its guard reads, which is why `trackCompletionDwell` clears it on every
    // other close.
    this.dwellLabel = null;
    this.unwatchWindow();
    this.docPopup.destroy();
    this.view.destroy();
  }
}
