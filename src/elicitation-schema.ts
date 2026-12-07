/**
 * Turns an elicitation's requested schema into form controls, the form's
 * values into the content to submit, and the API's rejection of that content
 * into per-field errors.
 *
 * The schema is flat: an object with top-level properties only. Each is a
 * boolean, a string (optionally formatted), a number or an integer, a choice
 * of one constant (`enum`, or `oneOf`/`anyOf` of titled constants), or an
 * array of such choices. Any other shape cannot be collected, and makes the
 * whole request unanswerable in the form.
 */

/**
 * The control a schema property is collected with. "unsupported" is a
 * property the form has no control for.
 */
export type ElicitationControl = "checkbox" | "text" | "select" | "multiselect" | "number" | "unsupported";

/** The input type of a text or number control. */
export type ElicitationInputType = "text" | "email" | "url" | "date" | "datetime-local" | "number";

export interface ElicitationOption {
  /** The choice's key in the form's values. */
  value: string;
  label: string;
  /** What the choice submits: the schema's constant, with its own type. */
  constant: string | number;
}

/** One schema property as a form control. */
export interface ElicitationField {
  /** The property's name: the key of its value in the submitted content. */
  name: string;
  control: ElicitationControl;
  /** The property's title, or its name without one. */
  label: string;
  /** Help text, from the property's description. */
  description?: string;
  required: boolean;
  /** Set for text and number controls. */
  inputType?: ElicitationInputType;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  /** True for an integer property: whole numbers only. */
  integer?: boolean;
  /** The choices of a select or multi-select, with their titles. */
  options?: ElicitationOption[];
  /** The fewest and most choices a multi-select accepts. */
  minItems?: number;
  maxItems?: number;
  /**
   * The property's default, when it fits the control: a select's is the
   * key of the default choice, a multi-select's the keys of the default
   * choices.
   */
  defaultValue?: string | number | boolean | string[];
  /**
   * True for a text control whose prefilled default may be cleared: it then
   * submits an empty string, because an omitted property gets its default
   * back on the server.
   */
  submitsEmpty?: boolean;
}

/**
 * A form's values by property name: a checkbox's state, an input's text, a
 * select's chosen key, or a multi-select's chosen keys.
 */
export type ElicitationValues = Record<string, string | boolean | string[]>;

/** A rejected submission's errors: per property, and for the form as a whole. */
export interface ElicitationErrors {
  fields: Record<string, string>;
  form: string | null;
}

const FORMAT_INPUT_TYPE: Record<string, ElicitationInputType> = {
  email: "email",
  uri: "url",
  date: "date",
  "date-time": "datetime-local",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * A property's choices: an `enum` (titled by `enumNames`), or `oneOf` /
 * `anyOf` of `{const, title}`. Undefined when the schema lists none; null
 * when it lists choices the form cannot offer.
 */
function choices(schema: Record<string, unknown>): ElicitationOption[] | null | undefined {
  let entries: Array<{ constant: unknown; title: unknown }>;
  const alternatives = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : undefined;
  if (Array.isArray(schema.enum)) {
    const names = Array.isArray(schema.enumNames) ? schema.enumNames : [];
    entries = schema.enum.map((constant, i) => ({ constant, title: names[i] }));
  } else if (alternatives) {
    if (!alternatives.every((alternative) => isRecord(alternative) && "const" in alternative)) return null;
    entries = alternatives.map((alternative) => ({ constant: alternative.const, title: alternative.title }));
  } else {
    return undefined;
  }
  const options: ElicitationOption[] = [];
  for (const { constant, title } of entries) {
    if (typeof constant !== "string" && typeof constant !== "number") return null;
    const value = String(constant);
    if (value === "" || options.some((option) => option.value === value)) continue;
    options.push({ value, label: text(title) ?? value, constant });
  }
  return options.length > 0 ? options : null;
}

/**
 * The form controls for a requested schema, one per top-level property in
 * the schema's order. A schema without properties yields none: the request
 * is a plain confirmation. A property the form cannot collect is
 * "unsupported".
 */
export function elicitationFields(schema: Record<string, unknown> | undefined): ElicitationField[] {
  const properties = isRecord(schema?.properties) ? schema.properties : {};
  const required = new Set(Array.isArray(schema?.required) ? schema.required.filter((name) => typeof name === "string") : []);
  return Object.entries(properties).map(([name, raw]) => {
    const property = isRecord(raw) ? raw : {};
    const base = {
      name,
      label: text(property.title) ?? name,
      description: text(property.description),
      required: required.has(name),
    };
    const fallback = property.default;

    // Choices win over the property's type: an integer enum is a select.
    const options = choices(property);
    if (options === null) return { ...base, control: "unsupported" };
    if (options) {
      const chosen = options.find((option) => option.constant === fallback);
      return { ...base, control: "select", options, defaultValue: chosen?.value };
    }

    if (property.type === "boolean") {
      return { ...base, control: "checkbox", defaultValue: typeof fallback === "boolean" ? fallback : undefined };
    }

    if (property.type === "array") {
      const items = isRecord(property.items) ? choices(property.items) : undefined;
      if (!items) return { ...base, control: "unsupported" };
      const defaults = Array.isArray(fallback) ? fallback : undefined;
      return {
        ...base,
        control: "multiselect",
        options: items,
        minItems: finite(property.minItems),
        maxItems: finite(property.maxItems),
        defaultValue: defaults && items.filter((option) => defaults.includes(option.constant)).map((option) => option.value),
      };
    }

    if (property.type === "number" || property.type === "integer") {
      return {
        ...base,
        control: "number",
        inputType: "number",
        minimum: finite(property.minimum),
        maximum: finite(property.maximum),
        integer: property.type === "integer",
        defaultValue: finite(fallback),
      };
    }

    if (property.type !== "string") return { ...base, control: "unsupported" };

    const minLength = finite(property.minLength);
    const hasDefault = typeof fallback === "string" && fallback !== "";
    return {
      ...base,
      control: "text",
      inputType: (typeof property.format === "string" && FORMAT_INPUT_TYPE[property.format]) || "text",
      minLength,
      maxLength: finite(property.maxLength),
      defaultValue: typeof fallback === "string" ? fallback : undefined,
      submitsEmpty: hasDefault && !(minLength !== undefined && minLength > 0) && property.format === undefined,
    };
  });
}

/** False when the schema has a property the form cannot collect. */
export function elicitationAnswerable(fields: ElicitationField[]): boolean {
  return fields.every((field) => field.control !== "unsupported");
}

/** The values a form starts with: each control's default, or empty. */
export function initialElicitationValues(fields: ElicitationField[]): ElicitationValues {
  const values: ElicitationValues = {};
  for (const field of fields) {
    if (field.control === "unsupported") continue;
    if (field.control === "checkbox") {
      values[field.name] = field.defaultValue === true;
    } else if (field.control === "multiselect") {
      values[field.name] = Array.isArray(field.defaultValue) ? field.defaultValue : [];
    } else if (field.inputType === "datetime-local" && typeof field.defaultValue === "string") {
      values[field.name] = toLocalDateTime(field.defaultValue);
    } else {
      values[field.name] = field.defaultValue === undefined ? "" : String(field.defaultValue);
    }
  }
  return values;
}

/**
 * The content to submit for a form's values. A checkbox always submits its
 * boolean; a number control submits a number; a select submits its choice's
 * constant with the constant's own type; a multi-select submits an array of
 * them; a date and time submits an RFC 3339 timestamp.
 *
 * A control left empty is omitted, so an optional property is absent rather
 * than an empty string, and a required one is left for the server to report.
 * The exception is a default the visitor cleared: the server fills an
 * omitted property with its default, so a cleared text control submits an
 * empty string and a cleared multi-select an empty array, where the schema
 * allows them.
 */
export function elicitationContent(fields: ElicitationField[], values: ElicitationValues): Record<string, unknown> {
  const content: Record<string, unknown> = {};
  for (const field of fields) {
    const value = values[field.name];
    if (field.control === "unsupported") continue;
    if (field.control === "checkbox") {
      content[field.name] = value === true;
      continue;
    }
    if (field.control === "multiselect") {
      const chosen = Array.isArray(value) ? value : [];
      const constants = (field.options ?? []).filter((option) => chosen.includes(option.value)).map((option) => option.constant);
      const clearedDefault = Array.isArray(field.defaultValue) && field.defaultValue.length > 0 && !(field.minItems && field.minItems > 0);
      if (constants.length > 0 || clearedDefault) content[field.name] = constants;
      continue;
    }
    if (field.control === "select") {
      const option = field.options?.find((candidate) => candidate.value === value);
      if (option) content[field.name] = option.constant;
      continue;
    }
    const entered = typeof value === "string" ? value.trim() : "";
    if (entered === "") {
      if (field.submitsEmpty) content[field.name] = "";
      continue;
    }
    if (field.control === "number") {
      const number = Number(entered);
      if (Number.isFinite(number)) content[field.name] = number;
    } else if (field.inputType === "datetime-local") {
      content[field.name] = fromLocalDateTime(entered);
    } else {
      content[field.name] = entered;
    }
  }
  return content;
}

/** How a submitted value reads in the answer shown after the form. */
export function formatElicitationValue(field: ElicitationField | undefined, value: unknown): string {
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) {
    return value.length > 0 ? value.map((entry) => formatElicitationValue(field, entry)).join(", ") : "None";
  }
  if (field?.options) {
    return field.options.find((option) => option.constant === value)?.label ?? String(value);
  }
  if (value === "") return "Left empty";
  if (field?.inputType === "datetime-local" && typeof value === "string") {
    const at = new Date(value);
    return Number.isNaN(at.getTime()) ? value : at.toLocaleString();
  }
  return typeof value === "string" ? value : JSON.stringify(value);
}

const CONTENT_PREFIX = "content.";

/** google.rpc codes of failures that sending again cannot fix. */
const CODE_NOT_FOUND = 5;
const CODE_FAILED_PRECONDITION = 9;

/**
 * Maps a failed respond call onto the form. The API rejects content that
 * does not match the requested schema with a google.rpc status whose details
 * list field violations: `content.<property>` is that property's error, and
 * `content` (or a property the form does not have) is an error of the form
 * as a whole. The API describes a violation as a predicate ("is required"),
 * so each reads as a sentence about its field's label, or about the answer.
 *
 * Any other failure is reported for the form: a request that was already
 * closed or no longer exists says so, and anything else shows its message
 * and invites another try.
 */
export function elicitationViolations(error: unknown, fields: ElicitationField[]): ElicitationErrors {
  const labels = new Map(fields.filter((field) => field.control !== "unsupported").map((field) => [field.name, field.label]));
  const errors: ElicitationErrors = { fields: {}, form: null };
  const general: string[] = [];
  let found = false;

  const details = (error as { details?: unknown } | null)?.details;
  for (const detail of Array.isArray(details) ? details : []) {
    const violations = isRecord(detail) ? detail.fieldViolations : undefined;
    for (const violation of Array.isArray(violations) ? violations : []) {
      if (!isRecord(violation)) continue;
      found = true;
      const field = typeof violation.field === "string" ? violation.field : "";
      const description = violationDescription(violation);
      const name = field.startsWith(CONTENT_PREFIX) ? field.slice(CONTENT_PREFIX.length) : null;
      const label = name === null ? undefined : labels.get(name);
      if (name !== null && label !== undefined) {
        const message = sentence(label, description);
        errors.fields[name] = errors.fields[name] ? `${errors.fields[name]} ${message}` : message;
      } else {
        general.push(sentence(name || "Your answer", description));
      }
    }
  }

  if (!found) {
    const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown };
    if (code === CODE_FAILED_PRECONDITION) {
      errors.form = "This request can no longer be answered.";
    } else if (code === CODE_NOT_FOUND || status === 404) {
      errors.form = "This request no longer exists.";
    } else {
      const message = error instanceof Error ? error.message : String(error);
      errors.form = `Couldn't send that: ${message}. Try again.`;
    }
  } else if (general.length > 0) {
    errors.form = general.join(" ");
  }
  return errors;
}

function violationDescription(violation: Record<string, unknown>): string {
  const localized = isRecord(violation.localizedMessage) ? text(violation.localizedMessage.message) : undefined;
  return text(violation.description) ?? localized ?? "is not valid";
}

/** A subject and the API's predicate about it, as one sentence. */
function sentence(subject: string, predicate: string): string {
  const joined = `${subject} ${predicate.trim()}`;
  return /[.!?]$/.test(joined) ? joined : `${joined}.`;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** An RFC 3339 timestamp as the local date and time a datetime-local input shows. */
function toLocalDateTime(value: string): string {
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return "";
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** A datetime-local input's local date and time as an RFC 3339 timestamp. */
function fromLocalDateTime(value: string): string {
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? value : at.toISOString();
}
