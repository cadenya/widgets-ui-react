import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { Flex } from "@radix-ui/themes";
import { APIError, type WidgetElicitation } from "@cadenya/widgets";
import { ElicitationForm } from "./elicitation-form.js";
import type { ElicitationItem } from "../timeline.js";
import { ELICITATION_SCHEMAS, TOOLS } from "../__stories__/mock-client.js";

function item(
  message: string,
  requestedSchema: Record<string, unknown> | undefined,
  overrides: Partial<WidgetElicitation> = {},
): ElicitationItem {
  const elicitation: WidgetElicitation = {
    id: `elicit_${overrides.requestKey ?? "0001"}`,
    toolCallId: "toolcall_story",
    turnSequence: 1,
    requestKey: "0001",
    message,
    requestedSchema,
    state: "WIDGET_ELICITATION_STATE_PENDING",
    createdAt: new Date().toISOString(),
    ...overrides,
  };
  return {
    kind: "elicitation",
    id: elicitation.id,
    toolCallId: elicitation.toolCallId,
    tool: TOOLS.bookTable,
    elicitation,
    state: elicitation.state,
    response: elicitation.response,
    createdAt: elicitation.createdAt,
  };
}

const slow = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const ALL_CONTROLS = {
  type: "object",
  properties: {
    name: { type: "string", title: "Name", description: "The name the booking is under.", minLength: 2, maxLength: 60 },
    email: { type: "string", title: "Email", format: "email" },
    guests: { type: "integer", title: "Guests", minimum: 1, maximum: 12, default: 2 },
    seating: {
      type: "string",
      title: "Seating",
      enum: ["indoor", "patio", "bar"],
      enumNames: ["Indoors", "On the patio", "At the bar"],
    },
    highChair: { type: "boolean", title: "High chair needed", description: "We keep two on hand." },
  },
  required: ["name", "email", "guests"],
};

const meta = {
  title: "Components/ElicitationForm",
  component: ElicitationForm,
  args: {
    item: item("A few details for your booking.", ALL_CONTROLS),
    onAccept: fn(async () => slow(600)),
    onDecline: fn(async () => slow(600)),
  },
  decorators: [
    (Story) => (
      <Flex direction="column" gap="3" m="6" style={{ width: "36rem", maxWidth: "100%" }}>
        <Story />
      </Flex>
    ),
  ],
} satisfies Meta<typeof ElicitationForm>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Every control in one form. */
export const AllControls: Story = {};

/** A boolean property is a checkbox. */
export const BooleanControl: Story = {
  name: "Control: boolean",
  args: {
    item: item("Should I let the restaurant know about allergies?", {
      type: "object",
      properties: {
        allergies: { type: "boolean", title: "Someone has allergies", description: "The kitchen will call you.", default: true },
      },
    }),
  },
};

/** A string property is a text input, with its length limits. */
export const TextControl: Story = {
  name: "Control: text",
  args: {
    item: item("Who is the booking for?", {
      type: "object",
      properties: {
        name: { type: "string", title: "Name", description: "Between 2 and 60 characters.", minLength: 2, maxLength: 60 },
      },
      required: ["name"],
    }),
  },
};

/** Formatted strings get the matching input type. */
export const FormattedTextControls: Story = {
  name: "Control: text formats",
  args: {
    item: item("How can the restaurant reach you?", {
      type: "object",
      properties: {
        email: { type: "string", title: "Email", format: "email" },
        website: { type: "string", title: "Website", format: "uri" },
        day: { type: "string", title: "Day", format: "date" },
        arrival: { type: "string", title: "Arrival", format: "date-time" },
      },
      required: ["email"],
    }),
  },
};

/** A string enum is a select, labelled by enumNames. */
export const SelectControl: Story = {
  name: "Control: select",
  args: {
    item: item("Where would you like to sit?", {
      type: "object",
      properties: {
        seating: {
          type: "string",
          title: "Seating",
          enum: ["indoor", "patio", "bar"],
          enumNames: ["Indoors", "On the patio", "At the bar"],
          default: "patio",
        },
      },
      required: ["seating"],
    }),
  },
};

/** Titled constants (`oneOf` / `anyOf` of `{const, title}`) and a numeric enum are selects too. */
export const TitledSelectControl: Story = {
  name: "Control: titled select",
  args: {
    item: item("Which table, and how spicy?", {
      type: "object",
      properties: {
        table: {
          type: "string",
          title: "Table",
          oneOf: [
            { const: "window", title: "By the window" },
            { const: "booth", title: "A booth" },
            { const: "bar", title: "At the bar" },
          ],
          default: "booth",
        },
        heat: { type: "integer", title: "Heat", enum: [1, 2, 3], enumNames: ["Mild", "Medium", "Hot"] },
      },
      required: ["table"],
    }),
  },
};

/** An array of choices is a checkbox group that submits an array. */
export const MultiSelectControl: Story = {
  name: "Control: multi-select",
  args: {
    item: item("Which evenings work for you?", {
      type: "object",
      properties: {
        evenings: {
          type: "array",
          title: "Evenings",
          description: "Pick one to three.",
          items: {
            anyOf: [
              { const: "thu", title: "Thursday" },
              { const: "fri", title: "Friday" },
              { const: "sat", title: "Saturday" },
            ],
          },
          minItems: 1,
          maxItems: 3,
          default: ["fri"],
        },
        extras: { type: "array", title: "Extras", items: { type: "string", enum: ["Cake", "Candles", "Flowers"] } },
      },
      required: ["evenings"],
    }),
  },
};

/** A property the form has no control for: the request can only be declined. */
export const Unanswerable: Story = {
  name: "Cannot be answered here",
  args: {
    item: item("Where should we deliver the order?", {
      type: "object",
      properties: {
        name: { type: "string", title: "Name" },
        address: { type: "object", title: "Address", properties: { street: { type: "string" }, city: { type: "string" } } },
      },
      required: ["name", "address"],
    }),
  },
};

/** A response to a request that already closed: the copy does not suggest trying again. */
export const AlreadyClosed: Story = {
  name: "Request already closed",
  args: {
    onAccept: fn(async () => {
      await slow(600);
      throw new APIError(400, { code: 9, message: "the elicitation is no longer open" });
    }),
  },
};

/** Number and integer properties are number inputs, with their bounds. */
export const NumberControls: Story = {
  name: "Control: number and integer",
  args: {
    item: item("How many are coming, and what is your budget?", {
      type: "object",
      properties: {
        guests: { type: "integer", title: "Guests", minimum: 1, maximum: 12, default: 2 },
        budget: { type: "number", title: "Budget per person", description: "In dollars.", minimum: 0 },
      },
      required: ["guests"],
    }),
  },
};

/** A schema without properties is a plain confirmation. */
export const Confirmation: Story = {
  args: { item: item("Charge the card on file for the $20 deposit?", undefined) },
};

/** The API rejects the content: violations show on their fields, and the form stays open. */
export const ValidationError: Story = {
  name: "Validation error",
  args: {
    onAccept: fn(async () => {
      await slow(600);
      throw new APIError(400, {
        code: 3,
        message: "content does not match the requested schema",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.BadRequest",
            fieldViolations: [
              { field: "content.email", description: "could not be delivered to" },
              { field: "content.guests", description: "must be at most 4 that evening" },
              { field: "content", description: "does not match the requested schema: bookings for tonight are closed" },
            ],
          },
        ],
      });
    }),
  },
};

/** The request fails for another reason: the form reports it and can be sent again. */
export const RequestFails: Story = {
  name: "Request fails",
  args: {
    onAccept: fn(async () => {
      await slow(600);
      throw new Error("widget session expired");
    }),
  },
};

export const Answered: Story = {
  args: {
    item: item("A few details for your booking.", ALL_CONTROLS, {
      state: "WIDGET_ELICITATION_STATE_RESPONDED",
      response: {
        action: "WIDGET_ELICITATION_ACTION_ACCEPT",
        content: { name: "Ada Lovelace", email: "ada@example.com", guests: 4, seating: "patio", highChair: false },
      },
    }),
  },
};

export const Declined: Story = {
  args: {
    item: item("A few details for your booking.", ALL_CONTROLS, {
      state: "WIDGET_ELICITATION_STATE_RESPONDED",
      response: { action: "WIDGET_ELICITATION_ACTION_DECLINE" },
    }),
  },
};

export const Expired: Story = {
  args: { item: item("A few details for your booking.", ALL_CONTROLS, { state: "WIDGET_ELICITATION_STATE_EXPIRED" }) },
};

export const Cancelled: Story = {
  args: { item: item("A few details for your booking.", ALL_CONTROLS, { state: "WIDGET_ELICITATION_STATE_CANCELLED" }) },
};

/** Two requests of one round: answering the first leaves the second open. */
export const TwoInOneTurn: Story = {
  name: "Two forms in one turn",
  render: (args) => (
    <>
      <ElicitationForm {...args} item={item("Who is the booking for?", ELICITATION_SCHEMAS.contact, { requestKey: "0001" })} />
      <ElicitationForm
        {...args}
        item={item("What kind of table would you like?", ELICITATION_SCHEMAS.booking, { requestKey: "0002" })}
      />
    </>
  ),
};
