// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Theme } from "@radix-ui/themes";
import type { WidgetElicitation } from "@cadenya/widgets";
import { ElicitationForm, type ElicitationFormProps } from "./elicitation-form.js";
import type { ElicitationItem } from "../timeline.js";

const SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", title: "Name", description: "Your full name.", minLength: 2, maxLength: 60 },
    email: { type: "string", title: "Email", format: "email" },
    guests: { type: "integer", title: "Guests", minimum: 1, maximum: 12, default: 2 },
    seating: { type: "string", title: "Seating", enum: ["indoor", "patio"], enumNames: ["Indoors", "On the patio"] },
    highChair: { type: "boolean", title: "High chair" },
  },
  required: ["name"],
};

function item(overrides: Partial<WidgetElicitation> = {}): ElicitationItem {
  const elicitation: WidgetElicitation = {
    id: "el1",
    toolCallId: "tc1",
    turnSequence: 1,
    requestKey: "0001",
    message: "A few details for your booking.",
    requestedSchema: SCHEMA,
    state: "WIDGET_ELICITATION_STATE_PENDING",
    createdAt: "2026-08-14T00:00:00Z",
    ...overrides,
  };
  return {
    kind: "elicitation",
    id: elicitation.id,
    toolCallId: elicitation.toolCallId,
    tool: { id: "tool_1", name: "BookTable" },
    elicitation,
    state: elicitation.state,
    response: elicitation.response,
    createdAt: elicitation.createdAt,
  };
}

function renderForm(props: ElicitationFormProps) {
  return render(
    <Theme>
      <ElicitationForm {...props} />
    </Theme>,
  );
}

function deferred() {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const input = (label: RegExp | string) => screen.getByLabelText(label) as HTMLInputElement;
const submit = () => screen.getByRole("button", { name: "Submit" }) as HTMLButtonElement;
const decline = () => screen.getByRole("button", { name: "Decline" }) as HTMLButtonElement;
const type = (label: RegExp | string, value: string) => fireEvent.change(input(label), { target: { value } });

function rejection(fieldViolations: unknown[]) {
  return Object.assign(new Error("content does not match the requested schema"), {
    status: 400,
    details: [{ "@type": "type.googleapis.com/google.rpc.BadRequest", fieldViolations }],
  });
}

describe("ElicitationForm controls", () => {
  it("shows the message above one control per property", () => {
    renderForm({ item: item() });
    expect(screen.getByText("A few details for your booking.")).toBeTruthy();
    expect(input(/Name/).type).toBe("text");
    expect(input(/Email/).type).toBe("email");
    expect(input(/Guests/).type).toBe("number");
    expect(screen.getByRole("combobox", { name: /Seating/ })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: /High chair/ })).toBeTruthy();
  });

  it("marks a required select and multi-select as required for assistive technology", () => {
    renderForm({
      item: item({
        requestedSchema: {
          properties: {
            size: { type: "string", title: "Size", oneOf: [{ const: "s", title: "Small" }] },
            tone: { type: "string", title: "Tone", enum: ["warm"] },
            days: { type: "array", title: "Days", items: { enum: ["fri", "sat"] } },
            extras: { type: "array", title: "Extras", items: { enum: ["cake"] } },
          },
          required: ["size", "days"],
        },
      }),
    });
    expect(screen.getByRole("combobox", { name: /Size/ }).getAttribute("aria-required")).toBe("true");
    expect(screen.getByRole("combobox", { name: /Tone/ }).getAttribute("aria-required")).toBeNull();
    expect(screen.getByRole("group", { name: /Days/ }).getAttribute("aria-required")).toBe("true");
    expect(screen.getByRole("group", { name: /Extras/ }).getAttribute("aria-required")).toBeNull();
  });

  it("collects titled and numeric choices with a select, and an array of choices with a checkbox group", () => {
    const onAccept = vi.fn();
    const { container } = renderForm({
      onAccept,
      item: item({
        requestedSchema: {
          properties: {
            level: { type: "integer", title: "Level", enum: [1, 2, 3], enumNames: ["Low", "Medium", "High"], default: 1 },
            days: {
              type: "array",
              title: "Days",
              items: { anyOf: [{ const: "fri", title: "Friday" }, { const: "sat", title: "Saturday" }, { const: "sun", title: "Sunday" }] },
              default: ["sat"],
            },
          },
        },
      }),
    });
    expect((screen.getByRole("checkbox", { name: "Saturday" }) as HTMLElement).getAttribute("aria-checked")).toBe("true");
    fireEvent.change(container.querySelector("select")!, { target: { value: "3" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Friday" }));
    fireEvent.click(submit());
    expect(onAccept).toHaveBeenCalledWith("el1", { level: 3, days: ["fri", "sat"] });
  });

  it("says a request with a property it cannot collect can't be answered here: no text box, no Submit, Decline stays", async () => {
    const onAccept = vi.fn();
    const onDecline = vi.fn(async () => {});
    renderForm({
      onAccept,
      onDecline,
      item: item({
        requestedSchema: {
          properties: {
            name: { type: "string", title: "Name" },
            address: { type: "object", title: "Address" },
          },
        },
      }),
    });
    expect(screen.getByRole("note").textContent).toContain("can't be answered here");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(submit().disabled).toBe(true);
    fireEvent.submit(submit().closest("form")!);
    expect(onAccept).not.toHaveBeenCalled();

    expect(decline().disabled).toBe(false);
    fireEvent.click(decline());
    await screen.findByText("You declined this request.");
    expect(onDecline).toHaveBeenCalledWith("el1");
  });

  it("submits an empty string when the visitor clears a prefilled optional value", () => {
    const onAccept = vi.fn();
    renderForm({
      onAccept,
      item: item({ requestedSchema: { properties: { note: { type: "string", title: "Note", default: "Window seat" } } } }),
    });
    expect(input("Note").value).toBe("Window seat");
    type("Note", "");
    fireEvent.click(submit());
    expect(onAccept).toHaveBeenCalledWith("el1", { note: "" });
  });

  it("applies the schema's constraints, defaults, help text and required marks", () => {
    renderForm({ item: item() });
    expect(input(/Name/).required).toBe(true);
    expect(input(/Name/).minLength).toBe(2);
    expect(input(/Name/).maxLength).toBe(60);
    expect(input(/Name/).getAttribute("aria-describedby")).toBe(screen.getByText("Your full name.").id);
    expect(input(/Email/).required).toBe(false);
    expect(input(/Guests/).value).toBe("2");
    expect(input(/Guests/).min).toBe("1");
    expect(input(/Guests/).max).toBe("12");
    expect(input(/Guests/).step).toBe("1");
  });

  it("maps uri, date and date-time formats to their input types", () => {
    renderForm({
      item: item({
        requestedSchema: {
          properties: {
            site: { type: "string", title: "Site", format: "uri" },
            day: { type: "string", title: "Day", format: "date" },
            arrival: { type: "string", title: "Arrival", format: "date-time" },
            budget: { type: "number", title: "Budget" },
          },
        },
      }),
    });
    expect(input("Site").type).toBe("url");
    expect(input("Day").type).toBe("date");
    expect(input("Arrival").type).toBe("datetime-local");
    expect(input("Budget").step).toBe("any");
  });

  it("renders a schema without properties as a plain confirmation", () => {
    const onAccept = vi.fn();
    renderForm({ item: item({ message: "Charge the deposit?", requestedSchema: undefined }), onAccept });
    expect(screen.getByText("Charge the deposit?")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(submit());
    expect(onAccept).toHaveBeenCalledWith("el1", {});
  });
});

describe("ElicitationForm without handlers", () => {
  it("disables a button that has no handler and never shows the request as answered", () => {
    renderForm({ item: item({ requestedSchema: undefined }) });
    expect(submit().disabled).toBe(true);
    expect(decline().disabled).toBe(true);
    fireEvent.submit(submit().closest("form")!);
    fireEvent.click(decline());
    expect(screen.getByRole("button", { name: "Submit" })).toBeTruthy();
    expect(screen.queryByText("You confirmed this request.")).toBeNull();
    expect(screen.queryByText("You declined this request.")).toBeNull();
  });

  it("keeps the button that does have a handler", () => {
    const onDecline = vi.fn();
    renderForm({ item: item(), onDecline });
    expect(submit().disabled).toBe(true);
    expect(decline().disabled).toBe(false);
    // Enter in a field submits the form; without an accept handler nothing happens.
    fireEvent.submit(submit().closest("form")!);
    expect(screen.getByRole("button", { name: "Submit" })).toBeTruthy();
  });
});

describe("ElicitationForm responses", () => {
  it("submits the entered content, locks while sending, then shows the answer read-only", async () => {
    const request = deferred();
    const onAccept = vi.fn(() => request.promise);
    const { container } = renderForm({ item: item(), onAccept });

    type(/Name/, "Ada Lovelace");
    type(/Guests/, "4");
    fireEvent.change(container.querySelector("select")!, { target: { value: "patio" } });
    fireEvent.click(screen.getByRole("checkbox", { name: /High chair/ }));
    fireEvent.click(submit());

    expect(onAccept).toHaveBeenCalledWith("el1", { name: "Ada Lovelace", guests: 4, seating: "patio", highChair: true });
    expect(submit().disabled).toBe(true);
    expect(decline().disabled).toBe(true);
    expect(input(/Name/).disabled).toBe(true);

    await act(async () => {
      request.resolve();
      await request.promise;
    });
    expect(screen.queryByRole("button", { name: "Submit" })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText("Ada Lovelace")).toBeTruthy();
    expect(screen.getByText("On the patio")).toBeTruthy();
    expect(screen.getByText("Yes")).toBeTruthy();
    expect(screen.getByText("A few details for your booking.")).toBeTruthy();
  });

  it("omits optional fields left empty", () => {
    const onAccept = vi.fn();
    renderForm({ item: item(), onAccept });
    type(/Name/, "Ada");
    type(/Guests/, "");
    fireEvent.click(submit());
    expect(onAccept).toHaveBeenCalledWith("el1", { name: "Ada", highChair: false });
  });

  it("declines without content and says the request was declined", async () => {
    const onDecline = vi.fn(async () => {});
    const onAccept = vi.fn();
    renderForm({ item: item(), onAccept, onDecline });
    fireEvent.click(decline());
    expect(onDecline).toHaveBeenCalledWith("el1");
    expect(onAccept).not.toHaveBeenCalled();
    await screen.findByText("You declined this request.");
    expect(screen.queryByRole("button", { name: "Decline" })).toBeNull();
  });

  it("ignores a second response while one is in flight", () => {
    const onAccept = vi.fn(() => new Promise<void>(() => {}));
    const onDecline = vi.fn();
    renderForm({ item: item(), onAccept, onDecline });
    type(/Name/, "Ada");
    fireEvent.click(submit());
    fireEvent.click(submit());
    fireEvent.click(decline());
    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(onDecline).not.toHaveBeenCalled();
  });
});

describe("ElicitationForm validation errors", () => {
  it("shows each field violation on its field and keeps the form open", async () => {
    const onAccept = vi
      .fn()
      .mockRejectedValueOnce(
        rejection([
          { field: "content.email", description: "must be an email address" },
          { field: "content.guests", description: "must be at most 12" },
        ]),
      )
      .mockResolvedValueOnce(undefined);
    renderForm({ item: item(), onAccept });
    type(/Name/, "Ada");
    fireEvent.click(submit());

    const emailError = await screen.findByText("Email must be an email address.");
    expect(emailError.closest("[data-field]")!.getAttribute("data-field")).toBe("email");
    expect(screen.getByText("Guests must be at most 12.").closest("[data-field]")!.getAttribute("data-field")).toBe("guests");
    expect(input(/Email/).getAttribute("aria-invalid")).toBe("true");
    expect(input(/Email/).getAttribute("aria-describedby")).toContain(emailError.id);
    expect(input(/Name/).getAttribute("aria-invalid")).toBeNull();
    expect(submit().disabled).toBe(false);
    expect(input(/Name/).value).toBe("Ada");

    // Editing a field clears its error; the other stays until the next try.
    type(/Email/, "ada@example.com");
    expect(screen.queryByText("Email must be an email address.")).toBeNull();
    expect(screen.getByText("Guests must be at most 12.")).toBeTruthy();

    fireEvent.click(submit());
    await waitFor(() => expect(screen.queryByRole("button", { name: "Submit" })).toBeNull());
    expect(onAccept).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("Guests must be at most 12.")).toBeNull();
  });

  it("shows a violation at content as a form-level error", async () => {
    const onAccept = vi.fn().mockRejectedValue(rejection([{ field: "content", description: "content is required" }]));
    renderForm({ item: item(), onAccept });
    type(/Name/, "Ada");
    fireEvent.click(submit());
    const error = await screen.findByText("Your answer content is required.");
    expect(error.closest("[data-field]")).toBeNull();
    expect(error.getAttribute("role")).toBe("alert");
    expect(submit().disabled).toBe(false);
  });

  it("reports any other failure for the form and lets the visitor retry", async () => {
    const onDecline = vi.fn().mockRejectedValue(new Error("network down"));
    renderForm({ item: item(), onDecline });
    fireEvent.click(decline());
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn't send that: network down. Try again.");
    expect(decline().disabled).toBe(false);
  });

  it("does not suggest another try when the request was already closed, and drops the error once the item closes", async () => {
    const closed = Object.assign(new Error("elicitation is not pending"), { status: 400, code: 9 });
    const onAccept = vi.fn().mockRejectedValue(closed);
    const { rerender } = renderForm({ item: item(), onAccept });
    type(/Name/, "Ada");
    fireEvent.click(submit());
    expect((await screen.findByRole("alert")).textContent).toBe("This request can no longer be answered.");

    rerender(
      <Theme>
        <ElicitationForm item={item({ state: "WIDGET_ELICITATION_STATE_EXPIRED" })} onAccept={onAccept} />
      </Theme>,
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("This request expired.");
  });
});

describe("ElicitationForm states", () => {
  it("shows an answered request read-only", () => {
    renderForm({
      item: item({
        state: "WIDGET_ELICITATION_STATE_RESPONDED",
        response: { action: "WIDGET_ELICITATION_ACTION_ACCEPT", content: { name: "Ada", guests: 4, highChair: false } },
      }),
    });
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("Ada")).toBeTruthy();
    expect(screen.getByText("4")).toBeTruthy();
    expect(screen.getByText("No")).toBeTruthy();
    expect(screen.queryByText("Email")).toBeNull();
  });

  it("shows a declined request", () => {
    renderForm({
      item: item({
        state: "WIDGET_ELICITATION_STATE_RESPONDED",
        response: { action: "WIDGET_ELICITATION_ACTION_DECLINE" },
      }),
    });
    expect(screen.getByText("You declined this request.")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("disables an expired request and says it expired", () => {
    const onAccept = vi.fn();
    renderForm({ item: item({ state: "WIDGET_ELICITATION_STATE_EXPIRED" }), onAccept });
    expect(screen.getByRole("status").textContent).toBe("This request expired.");
    expect(input(/Name/).disabled).toBe(true);
    expect(screen.getByRole("checkbox", { name: /High chair/ }).hasAttribute("disabled")).toBe(true);
    expect(submit().disabled).toBe(true);
    expect(decline().disabled).toBe(true);
    fireEvent.submit(submit().closest("form")!);
    expect(onAccept).not.toHaveBeenCalled();
  });

  it("disables a cancelled request and says it is no longer needed", () => {
    renderForm({ item: item({ state: "WIDGET_ELICITATION_STATE_CANCELLED" }) });
    expect(screen.getByRole("status").textContent).toBe("This request is no longer needed.");
    expect(input(/Name/).disabled).toBe(true);
    expect(submit().disabled).toBe(true);
  });

  it("closes an open form when the request expires underneath it", () => {
    const { rerender } = renderForm({ item: item(), onAccept: vi.fn() });
    expect(submit().disabled).toBe(false);
    rerender(
      <Theme>
        <ElicitationForm item={item({ state: "WIDGET_ELICITATION_STATE_EXPIRED" })} />
      </Theme>,
    );
    expect(submit().disabled).toBe(true);
    expect(screen.getByText("This request expired.")).toBeTruthy();
  });

  it("starts over when reused for another elicitation", () => {
    const { rerender } = renderForm({ item: item() });
    type(/Name/, "Ada");
    rerender(
      <Theme>
        <ElicitationForm item={item({ id: "el2" })} />
      </Theme>,
    );
    expect(input(/Name/).value).toBe("");
  });
});
