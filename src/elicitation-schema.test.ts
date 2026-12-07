import { describe, expect, it } from "vitest";
import {
  elicitationAnswerable,
  elicitationContent,
  elicitationFields,
  elicitationViolations,
  formatElicitationValue,
  initialElicitationValues,
} from "./elicitation-schema.js";

const SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", title: "Name", description: "Your full name.", minLength: 2, maxLength: 60 },
    email: { type: "string", format: "email" },
    site: { type: "string", format: "uri" },
    day: { type: "string", format: "date" },
    arrival: { type: "string", format: "date-time" },
    seating: { type: "string", title: "Seating", enum: ["indoor", "patio"], enumNames: ["Indoors", "On the patio"], default: "patio" },
    guests: { type: "integer", title: "Guests", minimum: 1, maximum: 12, default: 2 },
    budget: { type: "number", minimum: 0 },
    highChair: { type: "boolean", title: "High chair", default: true },
    quiet: { type: "boolean" },
  },
  required: ["name", "guests"],
};

const field = (name: string) => elicitationFields(SCHEMA).find((f) => f.name === name)!;

describe("elicitationFields", () => {
  it("yields one control per top-level property, in schema order", () => {
    expect(elicitationFields(SCHEMA).map((f) => [f.name, f.control])).toEqual([
      ["name", "text"],
      ["email", "text"],
      ["site", "text"],
      ["day", "text"],
      ["arrival", "text"],
      ["seating", "select"],
      ["guests", "number"],
      ["budget", "number"],
      ["highChair", "checkbox"],
      ["quiet", "checkbox"],
    ]);
  });

  it("uses the title as label, the description as help text, and marks required properties", () => {
    expect(field("name")).toMatchObject({ label: "Name", description: "Your full name.", required: true });
    expect(field("email")).toMatchObject({ label: "email", required: false });
    expect(field("email").description).toBeUndefined();
  });

  it("maps a string to a text input with its length limits", () => {
    expect(field("name")).toMatchObject({ control: "text", inputType: "text", minLength: 2, maxLength: 60 });
  });

  it("maps string formats to input types", () => {
    expect(field("email").inputType).toBe("email");
    expect(field("site").inputType).toBe("url");
    expect(field("day").inputType).toBe("date");
    expect(field("arrival").inputType).toBe("datetime-local");
  });

  it("maps a string enum to a select, labelled by enumNames", () => {
    expect(field("seating")).toMatchObject({
      control: "select",
      options: [
        { value: "indoor", label: "Indoors", constant: "indoor" },
        { value: "patio", label: "On the patio", constant: "patio" },
      ],
      defaultValue: "patio",
    });
  });

  it("labels enum options by their value without enumNames, and drops a default that is not an option", () => {
    const [plain] = elicitationFields({ properties: { size: { type: "string", enum: ["s", "m"], default: "xl" } } });
    expect(plain.options).toEqual([
      { value: "s", label: "s", constant: "s" },
      { value: "m", label: "m", constant: "m" },
    ]);
    expect(plain.defaultValue).toBeUndefined();
  });

  it("maps oneOf and anyOf of titled constants to a select with their titles", () => {
    const [oneOf, anyOf] = elicitationFields({
      properties: {
        size: { type: "string", oneOf: [{ const: "s", title: "Small" }, { const: "l", title: "Large" }], default: "l" },
        tone: { type: "string", anyOf: [{ const: "warm", title: "Warm" }, { const: "cool" }] },
      },
    });
    expect(oneOf).toMatchObject({
      control: "select",
      options: [
        { value: "s", label: "Small", constant: "s" },
        { value: "l", label: "Large", constant: "l" },
      ],
      defaultValue: "l",
    });
    expect(anyOf.options).toEqual([
      { value: "warm", label: "Warm", constant: "warm" },
      { value: "cool", label: "cool", constant: "cool" },
    ]);
  });

  it("lets an enum win over a number type, keeping each constant's type", () => {
    const [level, ratio] = elicitationFields({
      properties: {
        level: { type: "integer", enum: [1, 2, 3], enumNames: ["Low", "Medium", "High"], default: 2 },
        ratio: { type: "number", enum: [0.5, 1.5] },
      },
    });
    expect(level).toMatchObject({
      control: "select",
      options: [
        { value: "1", label: "Low", constant: 1 },
        { value: "2", label: "Medium", constant: 2 },
        { value: "3", label: "High", constant: 3 },
      ],
      defaultValue: "2",
    });
    expect(ratio.control).toBe("select");
    expect(ratio.options!.map((option) => option.constant)).toEqual([0.5, 1.5]);
  });

  it("maps an array of choices to a multi-select with its item limits and defaults", () => {
    const [byEnum, byAnyOf, byOneOf] = elicitationFields({
      properties: {
        days: { type: "array", title: "Days", items: { type: "string", enum: ["fri", "sat", "sun"] }, minItems: 1, maxItems: 2, default: ["sat", "nope"] },
        extras: { type: "array", items: { anyOf: [{ const: "cake", title: "Cake" }, { const: "candles", title: "Candles" }] } },
        codes: { type: "array", items: { oneOf: [{ const: 1, title: "One" }, { const: 2, title: "Two" }] }, default: [2] },
      },
    });
    expect(byEnum).toMatchObject({ control: "multiselect", label: "Days", minItems: 1, maxItems: 2, defaultValue: ["sat"] });
    expect(byEnum.options!.map((option) => option.value)).toEqual(["fri", "sat", "sun"]);
    expect(byAnyOf).toMatchObject({
      control: "multiselect",
      options: [
        { value: "cake", label: "Cake", constant: "cake" },
        { value: "candles", label: "Candles", constant: "candles" },
      ],
    });
    expect(byAnyOf.defaultValue).toBeUndefined();
    expect(byOneOf).toMatchObject({ control: "multiselect", defaultValue: ["2"] });
  });

  it("maps number and integer to number inputs with their bounds", () => {
    expect(field("guests")).toMatchObject({ control: "number", inputType: "number", minimum: 1, maximum: 12, integer: true, defaultValue: 2 });
    expect(field("budget")).toMatchObject({ control: "number", minimum: 0, integer: false });
    expect(field("budget").maximum).toBeUndefined();
  });

  it("maps a boolean to a checkbox", () => {
    expect(field("highChair")).toMatchObject({ control: "checkbox", defaultValue: true });
  });

  it("yields no controls for a schema without properties: a plain confirmation", () => {
    expect(elicitationFields(undefined)).toEqual([]);
    expect(elicitationFields({})).toEqual([]);
    expect(elicitationFields({ type: "object", properties: {} })).toEqual([]);
  });

  it("marks a property the form cannot collect as unsupported, never as text", () => {
    const fields = elicitationFields({
      properties: {
        tags: { type: "array", items: { type: "string" } },
        address: { type: "object" },
        either: { anyOf: [{ type: "string" }, { type: "null" }] },
        flags: { enum: [true, false] },
        untyped: {},
        none: { type: "string", enum: [] },
      },
    });
    expect(fields.map((f) => f.control)).toEqual(Array(6).fill("unsupported"));
    expect(elicitationAnswerable(fields)).toBe(false);
    expect(elicitationAnswerable(elicitationFields(SCHEMA))).toBe(true);
    expect(elicitationAnswerable([])).toBe(true);
    expect(initialElicitationValues(fields)).toEqual({});
    expect(elicitationContent(fields, {})).toEqual({});
  });
});

describe("initialElicitationValues", () => {
  it("starts each control at its default, or empty", () => {
    expect(initialElicitationValues(elicitationFields(SCHEMA))).toEqual({
      name: "",
      email: "",
      site: "",
      day: "",
      arrival: "",
      seating: "patio",
      guests: "2",
      budget: "",
      highChair: true,
      quiet: false,
    });
  });
});

describe("elicitationContent", () => {
  const fields = elicitationFields(SCHEMA);
  const empty = initialElicitationValues(elicitationFields({ properties: SCHEMA.properties }));

  it("submits numbers and integers as numbers", () => {
    const content = elicitationContent(fields, { ...empty, guests: "4", budget: "37.5" });
    expect(content.guests).toBe(4);
    expect(content.budget).toBe(37.5);
  });

  it("always submits a checkbox as a boolean", () => {
    const content = elicitationContent(fields, { ...empty, highChair: true, quiet: false });
    expect(content.highChair).toBe(true);
    expect(content.quiet).toBe(false);
  });

  it("omits empty fields instead of submitting empty strings", () => {
    const content = elicitationContent(fields, { ...empty, name: "Ada", seating: "", guests: "", budget: "  ", email: "" });
    expect(content).toEqual({ name: "Ada", highChair: true, quiet: false });
  });

  it("trims text and submits a select's value", () => {
    const content = elicitationContent(fields, { ...empty, name: "  Ada  ", seating: "indoor", day: "2026-03-04" });
    expect(content).toMatchObject({ name: "Ada", seating: "indoor", day: "2026-03-04" });
  });

  it("submits a date and time as an RFC 3339 timestamp", () => {
    const content = elicitationContent(fields, { ...empty, arrival: "2026-03-04T10:30" });
    expect(content.arrival).toBe(new Date("2026-03-04T10:30").toISOString());
  });

  it("submits a select's constant with its own type", () => {
    const numeric = elicitationFields({
      properties: {
        level: { type: "integer", enum: [1, 2, 3] },
        size: { oneOf: [{ const: "s", title: "Small" }] },
      },
    });
    expect(elicitationContent(numeric, { level: "2", size: "s" })).toEqual({ level: 2, size: "s" });
    expect(elicitationContent(numeric, { level: "", size: "" })).toEqual({});
  });

  it("submits a multi-select as an array of constants in the schema's order, omitting an empty one", () => {
    const multi = elicitationFields({
      properties: {
        days: { type: "array", items: { enum: ["fri", "sat", "sun"] } },
        codes: { type: "array", items: { anyOf: [{ const: 1 }, { const: 2 }] } },
      },
    });
    expect(initialElicitationValues(multi)).toEqual({ days: [], codes: [] });
    expect(elicitationContent(multi, { days: ["sun", "fri"], codes: ["2"] })).toEqual({ days: ["fri", "sun"], codes: [2] });
    expect(elicitationContent(multi, { days: [], codes: [] })).toEqual({});
  });

  it("submits an empty string for a cleared default, because an omitted property gets its default back", () => {
    const withDefault = elicitationFields({
      properties: {
        note: { type: "string", default: "Window seat" },
        plain: { type: "string" },
      },
    });
    expect(initialElicitationValues(withDefault)).toEqual({ note: "Window seat", plain: "" });
    expect(elicitationContent(withDefault, { note: "", plain: "" })).toEqual({ note: "" });
    expect(elicitationContent(withDefault, { note: "Booth", plain: "" })).toEqual({ note: "Booth" });
  });

  it("keeps omitting a cleared default where the schema forbids an empty value", () => {
    const strict = elicitationFields({
      properties: {
        name: { type: "string", default: "Ada", minLength: 1 },
        email: { type: "string", default: "ada@example.com", format: "email" },
        size: { type: "string", enum: ["s", "m"], default: "m" },
        guests: { type: "integer", default: 2 },
      },
    });
    expect(elicitationContent(strict, { name: "", email: "", size: "", guests: "" })).toEqual({});
  });

  it("submits an empty array for a cleared multi-select default, unless items are required", () => {
    const multi = elicitationFields({
      properties: {
        days: { type: "array", items: { enum: ["fri", "sat"] }, default: ["fri"] },
        must: { type: "array", items: { enum: ["a", "b"] }, default: ["a"], minItems: 1 },
      },
    });
    expect(elicitationContent(multi, { days: [], must: [] })).toEqual({ days: [] });
  });

  it("submits nothing for a confirmation", () => {
    expect(elicitationContent([], {})).toEqual({});
  });
});

describe("formatElicitationValue", () => {
  it("reads booleans as Yes/No and select values by their label", () => {
    expect(formatElicitationValue(field("highChair"), false)).toBe("No");
    expect(formatElicitationValue(field("highChair"), true)).toBe("Yes");
    expect(formatElicitationValue(field("seating"), "patio")).toBe("On the patio");
    expect(formatElicitationValue(field("guests"), 4)).toBe("4");
    expect(formatElicitationValue(undefined, "plain")).toBe("plain");
    const [level, days] = elicitationFields({
      properties: {
        level: { type: "integer", enum: [1, 2], enumNames: ["Low", "High"] },
        days: { type: "array", items: { anyOf: [{ const: "fri", title: "Friday" }, { const: "sat", title: "Saturday" }] } },
      },
    });
    expect(formatElicitationValue(level, 2)).toBe("High");
    expect(formatElicitationValue(days, ["fri", "sat"])).toBe("Friday, Saturday");
    expect(formatElicitationValue(days, [])).toBe("None");
  });
});

describe("elicitationViolations", () => {
  const fields = elicitationFields(SCHEMA);
  const rejection = (fieldViolations: unknown[]) =>
    Object.assign(new Error("content does not match the requested schema"), {
      status: 400,
      code: 3,
      details: [{ "@type": "type.googleapis.com/google.rpc.BadRequest", fieldViolations }],
    });

  it("puts a content.<property> violation on that property", () => {
    const errors = elicitationViolations(
      rejection([
        { field: "content.email", description: "must be an email address" },
        { field: "content.guests", description: "must be at most 12" },
      ]),
      fields,
    );
    expect(errors).toEqual({
      fields: { email: "email must be an email address.", guests: "Guests must be at most 12." },
      form: null,
    });
  });

  it("treats a violation at content as an error of the form", () => {
    const errors = elicitationViolations(rejection([{ field: "content", description: "content is required" }]), fields);
    expect(errors).toEqual({ fields: {}, form: "Your answer content is required." });
  });

  it("reports a violation on a property the form does not have for the form", () => {
    const errors = elicitationViolations(
      rejection([
        { field: "content.unknown", description: "unexpected property" },
        { field: "content.name", description: "is required" },
      ]),
      fields,
    );
    expect(errors).toEqual({ fields: { name: "Name is required." }, form: "unknown unexpected property." });
  });

  it("joins several violations of one property", () => {
    const errors = elicitationViolations(
      rejection([
        { field: "content.name", description: "is too short." },
        { field: "content.name", description: "must not be blank." },
      ]),
      fields,
    );
    expect(errors.fields.name).toBe("Name is too short. Name must not be blank.");
  });

  it("reports any other failure for the form with its message", () => {
    expect(elicitationViolations(new Error("network down"), fields)).toEqual({
      fields: {},
      form: "Couldn't send that: network down. Try again.",
    });
    expect(elicitationViolations(Object.assign(new Error("gone"), { details: [{ reason: "X" }] }), fields).form).toContain("gone");
  });

  it("does not invite a retry that cannot work: a closed or missing request", () => {
    const closed = Object.assign(new Error("elicitation is not pending"), { status: 400, code: 9 });
    expect(elicitationViolations(closed, fields)).toEqual({ fields: {}, form: "This request can no longer be answered." });
    const byCode = Object.assign(new Error("not found"), { status: 404, code: 5 });
    const byStatus = Object.assign(new Error("not found"), { status: 404 });
    expect(elicitationViolations(byCode, fields).form).toBe("This request no longer exists.");
    expect(elicitationViolations(byStatus, fields).form).toBe("This request no longer exists.");
  });
});
