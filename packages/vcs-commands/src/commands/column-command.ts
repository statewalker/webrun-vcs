/**
 * `git column` (builtin/column.c): lines of input laid out in columns.
 *
 * @example
 * ```typescript
 * await git.column().setMode("column").setWidth(20).setInput("one\ntwo\nthree\n").call();
 * // { exitCode: 0, stdout: "one   two   three\n", stderr: "" }
 * ```
 *
 * @module
 */

import { decodeGitPath } from "@statewalker/vcs-utils/encoding";

import { InvalidConfigError } from "../errors/index.js";
import { GitCommand } from "../git-command.js";
import type { PlumbingTextOutput } from "./check-ref-format-command.js";
import {
  applyColumnOption,
  ColumnOptionError,
  columnConfigOf,
  finalizeColopts,
  printColumns,
  terminalColumnsOf,
} from "./column/index.js";

/**
 * `git column [--command=<name>] [--mode=<style> | --raw-mode=<n>] [--width=<width>]
 * [--indent=<string>] [--nl=<string>] [--padding=<n>]` over {@link setInput} (git's stdin).
 *
 * The layout starts from `column.ui` (and `column.<name>` with {@link setCommand}), then
 * {@link setMode} and {@link setRawMode} apply in the order they are called, as git parses
 * its options. `auto` never lays out (no terminal). The width is {@link setWidth}, else
 * {@link setColumns} or the host's `$COLUMNS` less one, else 79. A configured value git
 * refuses dies as git (exit 128, its lines on stderr); so does `--mode=<bad>` (exit 129) and,
 * from git 2.44, a negative padding.
 */
export class ColumnCommand extends GitCommand<PlumbingTextOutput> {
  private input = "";
  private command?: string;
  private modes: Array<{ mode: string | boolean } | { raw: number }> = [];
  private width = 0;
  private padding = 1;
  private indent?: string;
  private nl?: string;
  private columns?: number;
  private compatibility: "2.43" | "2.56" = "2.56";

  /** The lines to lay out (git's stdin, read as `strbuf_getline`: a CR before the LF goes). */
  setInput(input: string | Uint8Array): this {
    this.checkCallable();
    this.input = typeof input === "string" ? input : decodeGitPath(input);
    return this;
  }

  /** `--command=<name>` (as the first argument): `column.<name>` is read after `column.ui`. */
  setCommand(name: string): this {
    this.checkCallable();
    this.command = name;
    return this;
  }

  /** `--mode=<style>` (a string), `--mode` (`true`: `always`) or `--no-mode` (`false`). */
  setMode(mode: string | boolean = true): this {
    this.checkCallable();
    this.modes.push({ mode });
    return this;
  }

  /** `--raw-mode=<n>`: the layout bits (`colopts`) themselves, replacing what came before. */
  setRawMode(colopts: number): this {
    this.checkCallable();
    this.modes.push({ raw: colopts });
    return this;
  }

  /** `--width=<n>`: the width to fill (0: the terminal's less one). */
  setWidth(width: number): this {
    this.checkCallable();
    this.width = width;
    return this;
  }

  /** `--padding=<n>`: spaces between cells (default 1). */
  setPadding(padding: number): this {
    this.checkCallable();
    this.padding = padding;
    return this;
  }

  /** `--indent=<string>`: before each line of a table or `plain` layout. */
  setIndent(indent: string): this {
    this.checkCallable();
    this.indent = indent;
    return this;
  }

  /** `--nl=<string>`: after each line of a table or `plain` layout (default a newline). */
  setNl(nl: string): this {
    this.checkCallable();
    this.nl = nl;
    return this;
  }

  /** The terminal's width (`$COLUMNS`; default the host environment's, else 80). */
  setColumns(columns: number): this {
    this.checkCallable();
    this.columns = columns;
    return this;
  }

  /** The git version whose behaviour to follow (default 2.56). */
  setCompatibility(version: "2.43" | "2.56"): this {
    this.checkCallable();
    this.compatibility = version;
    return this;
  }

  async call(): Promise<PlumbingTextOutput> {
    this.checkCallable();
    this.setCallable(false);
    let colopts: number;
    try {
      colopts = columnConfigOf(this._workingCopy, this.command);
      for (const step of this.modes) {
        if ("raw" in step) {
          if (step.raw < 0 && this.compatibility !== "2.43") {
            throw new ColumnOptionError(
              "error: option `raw-mode' expects a non-negative integer value with an optional k/m/g suffix",
              129,
            );
          }
          colopts = step.raw >>> 0;
        } else colopts = applyColumnOption(colopts, step.mode);
      }
    } catch (error) {
      if (error instanceof ColumnOptionError) {
        return { exitCode: error.exitCode, stdout: "", stderr: `${error.message}\n` };
      }
      if (error instanceof InvalidConfigError) {
        return { exitCode: 128, stdout: "", stderr: `${error.message}\n` };
      }
      throw error;
    }
    if (this.padding < 0 && this.compatibility !== "2.43") {
      return { exitCode: 128, stdout: "", stderr: "fatal: --padding must be non-negative\n" };
    }
    colopts = finalizeColopts(colopts);
    try {
      const stdout = printColumns(readLines(this.input), colopts, {
        width: this.width,
        padding: this.padding,
        ...(this.indent !== undefined ? { indent: this.indent } : {}),
        ...(this.nl !== undefined ? { nl: this.nl } : {}),
        termColumns: terminalColumnsOf(this._workingCopy, this.columns),
      });
      return { exitCode: 0, stdout, stderr: "" };
    } catch (error) {
      if (!(error instanceof ColumnOptionError)) throw error;
      return { exitCode: error.exitCode, stdout: "", stderr: `${error.message}\n` };
    }
  }
}

/** strbuf_getline over the whole input: lines without their LF (or CR LF); a last partial one kept. */
export function readLines(input: string): string[] {
  if (input === "") return [];
  const lines = input.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}
