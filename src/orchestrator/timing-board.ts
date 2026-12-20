/** One frame of the interactive timing board. Only the clock and events change between frames. */
import { cutAt, named } from './excerpt.js';
import type { BoardRow, Outcome } from './progress.js';

export type TimingRow = BoardRow & {
  since?: number;
  result?: { outcome: Outcome; details: readonly string[] };
};

type Frame = {
  now: number;
  elapsed: number;
  scale: number;
  columns: number;
  room: number;
  nameWidth: number;
  styled: boolean;
  final: boolean;
};

const SPINNER = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const FRACTIONS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉'];

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(2)}s`;
}

function tint(frame: Frame, code: number, text: string): string {
  return frame.styled && text !== '' ? `\u001b[${code}m${text}\u001b[0m` : text;
}

function elapsedAt(row: TimingRow, now: number): number {
  if (row.result) return row.result.outcome.ms ?? 0;
  return row.since === undefined ? 0 : Math.max(0, now - row.since);
}

/** The longest observed duration sets the axis once it reaches the right edge. */
export function extendScale(scale: number, rows: readonly TimingRow[], now: number): number {
  for (const row of rows) scale = Math.max(scale, elapsedAt(row, now));
  return scale;
}

/** Round to the nearest eighth of a cell, keeping even a short positive time visible. */
export function timingBar(ms: number, scale: number, width: number): string {
  if (ms <= 0 || width === 0) return '';
  const units = Math.min(width * 8, Math.max(1, Math.round(ms / scale * width * 8)));
  return '█'.repeat(Math.floor(units / 8)) + (FRACTIONS[units % 8] ?? '');
}

type Cell = { mark: string; dot: string; color: number; time: string };

function cell(row: TimingRow, frame: Frame): Cell {
  const outcome = row.result?.outcome;
  if (outcome) {
    if (outcome.ms === null) return { mark: '○', dot: '○', color: 2, time: 'skip' };
    const failed = outcome.mark === '✘';
    return { mark: outcome.mark, dot: failed ? '×' : '●', color: failed ? 31 : 32, time: seconds(outcome.ms) };
  }
  if (frame.final) return { mark: '○', dot: '○', color: 2, time: 'not run' };
  if (row.since === undefined) return { mark: '·', dot: '·', color: 2, time: '— ' };
  const mark = SPINNER.charAt(Math.floor(frame.elapsed / 100) % SPINNER.length);
  return { mark, dot: '◉', color: 36, time: `${(elapsedAt(row, frame.now) / 1000).toFixed(1)}s ` };
}

type Layout = { name: number; bar: number; width: number };

function layout(frame: Frame): Layout {
  // Two spaces of indent, mark, space, name, two spaces, bar, rule and eight time cells.
  const width = Math.max(1, frame.columns - 1);
  const name = Math.min(frame.nameWidth, Math.max(1, width - 15));
  const bar = Math.min(60, width - name - 15);
  return { name, bar: bar >= Math.max(12, seconds(frame.scale).length + 4) ? bar : 0, width };
}

function axis(frame: Frame, size: Layout): string {
  const limit = seconds(frame.scale);
  const rule = '─'.repeat(size.bar - limit.length - 4);
  return tint(frame, 2, `    ${'Check'.padEnd(size.name)}  0s ${rule} ${limit}  Elapsed`);
}

function rowLine(row: TimingRow, frame: Frame, size: Layout): string {
  const { mark, color, time } = cell(row, frame);
  const text = named(row.name);
  if (size.width < 16) return cutAt(`${mark} ${text}`, size.width);
  const label = cutAt(text, size.name).padEnd(size.name);
  const bar = timingBar(elapsedAt(row, frame.now), frame.scale, size.bar);
  const muted = color === 32 ? 2 : color;
  const track = size.bar === 0 ? '' : tint(frame, muted, bar.padEnd(size.bar)) + tint(frame, 2, '│');
  const name = color === 32 ? label : tint(frame, color, label);
  return `  ${tint(frame, color, mark)} ${name}  ${track}${tint(frame, muted, time.padStart(8))}`;
}

function strip(rows: readonly TimingRow[], frame: Frame): string {
  let previous: number | undefined;
  return rows.map((row) => {
    const { dot, color } = cell(row, frame);
    const gap = previous !== undefined && previous !== row.wave ? ' ' : '';
    previous = row.wave;
    return gap + tint(frame, color, dot);
  }).join('');
}

function footer(rows: readonly TimingRow[], frame: Frame, size: Layout): string {
  const done = rows.filter((row) => row.result).length;
  const count = `${done}/${rows.length} done  ${seconds(frame.elapsed)}`;
  const width = size.bar === 0 ? size.width : size.name + size.bar + 15;
  const cells = rows.length + Math.max(0, new Set(rows.map((r) => r.wave)).size - 1);
  const gap = width - cells - count.length - 2;
  if (gap < 2) return cutAt(count, size.width);
  return `  ${strip(rows, frame)}${' '.repeat(gap)}${count}`;
}

/** In a short window follow active work. At close all rows can safely scroll. */
function visibleRows(rows: readonly TimingRow[], room: number): readonly TimingRow[] {
  if (rows.length <= room) return rows;
  const running = rows.filter((row) => row.since !== undefined && !row.result);
  const rest = rows.filter((row) => row.since === undefined || row.result);
  return [...running, ...rest].slice(0, Math.max(1, room - 1));
}

/** Keep a failure in sight during the run. Its complete details follow the final chart. */
function preview(rows: readonly TimingRow[], width: number): string[] {
  const failed = rows.find((row) => row.result?.outcome.mark === '✘');
  if (!failed) return [];
  const detail = failed.result?.details.find((line) => !line.includes('baselined (grandfathered)'));
  const text = named(`✘ ${failed.name}  ${detail?.trim() ?? 'failed'}`);
  // Tool output can contain double-width characters. Bound the live line
  // conservatively without changing the text kept in the final transcript.
  return [cutAt(text, /^[\x20-\x7e✘]*$/u.test(text) ? width : Math.max(1, Math.floor(width / 2)))];
}

function chart(rows: readonly TimingRow[], frame: Frame, size: Layout): string[] {
  const room = frame.final ? Infinity : frame.room;
  const showAxis = size.bar > 0 && room >= 3;
  const showCount = room >= 2;
  const available = room - Number(showAxis) - Number(showCount);
  const shown = visibleRows(rows, available);
  const lines = showAxis ? [axis(frame, size)] : [];
  for (const row of shown) lines.push(rowLine(row, frame, size));
  if (shown.length < rows.length && shown.length < available) {
    lines.push(cutAt(`  … ${rows.length - shown.length} more`, size.width));
  }
  if (!showCount) return lines;
  if (lines.length + 2 < room) lines.push('');
  lines.push(footer(rows, frame, size));
  return lines;
}

/** Keep the full status and excerpt for exceptions, including masked findings.
 * A narrow window must never cause a check's full name or tag to be lost. */
function notes(row: TimingRow, frame: Frame, size: Layout): string[] {
  const { result, name } = row;
  if (!result) return [`  ○ ${name}  not run  ${row.description}`];
  const { outcome, details } = result;
  if (outcome.mark === '✔' && !outcome.tag && !details.length && name.length <= size.name) return [];
  const time = outcome.ms === null ? 'skip' : seconds(outcome.ms);
  const tag = outcome.tag ? `  ${outcome.tag}` : '';
  const heading = `  ${outcome.mark} ${name}  ${time}  ${outcome.text}${tag}`;
  return [outcome.mark === '✘' ? tint(frame, 31, heading) : heading, ...details];
}

export function boardLines(rows: readonly TimingRow[], frame: Frame): string[] {
  if (!rows.length) return [];
  const size = layout(frame);
  const lines = chart(rows, frame, size);
  if (frame.final) {
    const details = rows.flatMap((row) => notes(row, frame, size));
    if (details.length) return lines.concat('', details);
  } else if (lines.length < frame.room) {
    lines.push(...preview(rows, size.width));
  }
  return lines;
}
