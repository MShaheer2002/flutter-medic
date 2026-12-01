// How tools and steps point at an element, and typing into a field that has no key.
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

import { callChecked, toolText } from "./mcp-clients.js";

export interface Selector {
  key?: string;
  identifier?: string;
  text?: string;
  type?: string;
  coordinates?: { x: number; y: number };
  /** enter_text only: whatever field has focus. */
  focused?: boolean;
}

const SELECTOR_NAMES = ["key", "identifier", "text", "type", "coordinates", "focused"] as const;

export function assertOneSelector(selector: Selector): void {
  const given = SELECTOR_NAMES.filter((name) => selector[name] !== undefined && selector[name] !== false);
  if (given.length !== 1) {
    throw new Error(`Give exactly one of ${SELECTOR_NAMES.join(", ")} — got ${given.length ? given.join(" and ") : "none"}.`);
  }
}

interface Field {
  type: string;
  key?: string;
  label?: string;
  value?: string;
  obscured: boolean;
  bounds: { x: number; y: number; width: number; height: number };
}

const quoted = (line: string, name: string) => line.match(new RegExp(`(?:^|, )${name}: "(.*?)"(?=, \\w+: |$)`))?.[1];

/** Text fields from Marionette's element listing, one element per line. */
export function parseTextFields(elements: string): Field[] {
  return elements.split("\n").flatMap((line) => {
    const type = line.match(/^Type: ([\w<>]+)/)?.[1];
    const bounds = line.match(/bounds: (\{[^}]*\})/)?.[1];
    if (!type || !bounds || !/TextField|TextFormField|EditableText/.test(type)) return [];
    return [{
      type,
      key: quoted(line, "Key"),
      label: quoted(line, "label"),
      value: quoted(line, "Text"),
      obscured: quoted(line, "obscureText") === "true",
      bounds: JSON.parse(bounds),
    }];
  });
}

const centre = ({ bounds: b }: Field) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
const holds = ({ bounds: b }: Field, p: { x: number; y: number }) =>
  p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height;

function findField(fields: Field[], { text, type, coordinates }: Selector): Field {
  const same = (a: string | undefined) => a?.toLowerCase() === text?.toLowerCase();
  const found = fields.filter((f) =>
    coordinates ? holds(f, coordinates) : type ? f.type === type : same(f.label) || same(f.value),
  );
  if (found.length === 1) return found[0];
  const listed = fields.map((f) => f.label ?? f.value ?? f.key ?? f.type).join(", ") || "none";
  const what = JSON.stringify({ text, type, coordinates });
  throw new Error(
    `${found.length === 0 ? "No" : "More than one"} text field matches ${what}. Text fields on screen: ${listed}.`,
  );
}

const elementsOf = async (marionette: Client) => toolText(await callChecked(marionette, "get_interactive_elements"));

/**
 * Types into a field. Marionette only takes key, identifier or "focused", so
 * for the rest we find the field, tap it and type into the focus — refusing
 * anything that isn't a text field, because tapping one leaves the PREVIOUS
 * field focused and the text would silently land there.
 */
export async function enterTextInto(
  marionette: Client,
  selector: Selector,
  input: string,
  focusDelayMs = 300,
): Promise<{ verified: boolean }> {
  assertOneSelector(selector);
  const { key, identifier, focused } = selector;
  if (key !== undefined || identifier !== undefined) {
    await callChecked(marionette, "enter_text", { key, identifier, input });
    return { verified: true };
  }
  if (focused) {
    await callChecked(marionette, "enter_text", { focused_element: true, input });
    return { verified: false };
  }

  const field = findField(parseTextFields(await elementsOf(marionette)), selector);
  await callChecked(marionette, "tap", { coordinates: centre(field) });
  await new Promise((r) => setTimeout(r, focusDelayMs));
  await callChecked(marionette, "enter_text", { focused_element: true, input });

  if (field.obscured) return { verified: false }; // its value is never listed
  const after = parseTextFields(await elementsOf(marionette));
  const same = after.find((f) =>
    field.key ? f.key === field.key : field.label ? f.label === field.label : holds(f, centre(field)),
  );
  if (same && same.value !== input && after.some((f) => f !== same && f.value === input)) {
    throw new Error("The text went into a different field than the one targeted.");
  }
  return { verified: same?.value === input };
}
