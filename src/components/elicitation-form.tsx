"use client";

import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { Button, Card, Checkbox, CheckboxGroup, Flex, Select, Text, TextField } from "@radix-ui/themes";
import type { WidgetElicitationResponse } from "@cadenya/widgets";
import { isElicitationOpen, type ElicitationItem } from "../timeline.js";
import {
  elicitationAnswerable,
  elicitationContent,
  elicitationFields,
  elicitationViolations,
  formatElicitationValue,
  initialElicitationValues,
  type ElicitationErrors,
  type ElicitationField,
  type ElicitationValues,
} from "../elicitation-schema.js";

export interface ElicitationFormProps {
  item: ElicitationItem;
  /**
   * Response handlers. A returned promise is awaited: the form locks while
   * the request is in flight, and once it settles the form is replaced by
   * the answer. A rejection keeps the form open: field violations from the
   * API show on their fields, anything else above the buttons. Without a
   * handler its button is disabled: nothing would be sent.
   */
  onAccept?: (elicitationId: string, content: Record<string, unknown>) => void | Promise<void>;
  onDecline?: (elicitationId: string) => void | Promise<void>;
}

const NO_ERRORS: ElicitationErrors = { fields: {}, form: null };

const CLOSED_NOTICE: Partial<Record<ElicitationItem["state"], string>> = {
  WIDGET_ELICITATION_STATE_EXPIRED: "This request expired.",
  WIDGET_ELICITATION_STATE_CANCELLED: "This request is no longer needed.",
};

/**
 * A tool's request for input: its message and a form built from the
 * requested schema, one control per property, with Submit and Decline. A
 * schema without properties is a plain confirmation. Once answered the form
 * gives way to a read-only view of the answer; an expired or cancelled
 * request shows its form disabled and says why. A schema with a property
 * the form has no control for cannot be answered here: it says so and can
 * only be declined.
 */
export function ElicitationForm(props: ElicitationFormProps) {
  // Form state belongs to one elicitation: an instance reused for another
  // starts over.
  return <ElicitationCard key={props.item.id} {...props} />;
}

function ElicitationCard({ item, onAccept, onDecline }: ElicitationFormProps) {
  const schema = item.elicitation.requestedSchema;
  const fields = useMemo(() => elicitationFields(schema), [schema]);
  const [values, setValues] = useState<ElicitationValues>(() => initialElicitationValues(fields));
  const [pending, setPending] = useState<"accept" | "decline" | null>(null);
  const [errors, setErrors] = useState<ElicitationErrors>(NO_ERRORS);
  // What this form sent, shown until the item itself carries the response.
  const [sent, setSent] = useState<WidgetElicitationResponse | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const open = isElicitationOpen(item);
  const response = item.response ?? (open ? sent : null);
  const closedNotice = CLOSED_NOTICE[item.state];
  const answered = item.state === "WIDGET_ELICITATION_STATE_RESPONDED" || (open && sent !== null);
  const locked = !open || pending !== null;
  const answerable = elicitationAnswerable(fields);
  const canAccept = !locked && answerable && onAccept !== undefined;
  const canDecline = !locked && onDecline !== undefined;
  // Errors are about a response the visitor can still correct.
  const shown = open ? errors : NO_ERRORS;

  const respond = async (decision: "accept" | "decline") => {
    if (decision === "accept" ? !canAccept : !canDecline) return;
    setPending(decision);
    setErrors(NO_ERRORS);
    try {
      if (decision === "accept") {
        const content = elicitationContent(fields, values);
        await onAccept?.(item.id, content);
        if (mounted.current) setSent({ action: "WIDGET_ELICITATION_ACTION_ACCEPT", content });
      } else {
        await onDecline?.(item.id);
        if (mounted.current) setSent({ action: "WIDGET_ELICITATION_ACTION_DECLINE" });
      }
    } catch (err) {
      if (mounted.current) setErrors(elicitationViolations(err, fields));
    } finally {
      if (mounted.current) setPending(null);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void respond("accept");
  };

  const change = (name: string, value: string | boolean | string[]) => {
    setValues((current) => ({ ...current, [name]: value }));
    setErrors((current) => {
      if (!(name in current.fields)) return current;
      const { [name]: _cleared, ...rest } = current.fields;
      return { ...current, fields: rest };
    });
  };

  const stateClass = answered ? "responded" : closedNotice ? "closed" : "open";

  return (
    <Card size="2" className={`cdny-elicitation cdny-elicitation-${stateClass}`} data-elicitation-id={item.id}>
      {answered ? (
        <Flex direction="column" gap="3">
          <Message item={item} />
          <Answer fields={fields} response={response} />
        </Flex>
      ) : (
        <form onSubmit={submit}>
          <Flex direction="column" gap="3">
            <Message item={item} />
            {answerable ? (
              fields.map((field) => (
                <Field
                  key={field.name}
                  field={field}
                  value={values[field.name]}
                  error={shown.fields[field.name]}
                  disabled={locked}
                  onChange={(value) => change(field.name, value)}
                />
              ))
            ) : (
              <Text className="cdny-elicitation-notice cdny-elicitation-unsupported" size="2" color="gray" role="note">
                This request can't be answered here: it asks for input this form can't collect. You can decline it.
              </Text>
            )}
            {shown.form && (
              <Text className="cdny-elicitation-error" size="2" color="red" role="alert">
                {shown.form}
              </Text>
            )}
            {closedNotice && (
              <Text className="cdny-elicitation-notice" size="2" color="gray" role="status">
                {closedNotice}
              </Text>
            )}
            <Flex className="cdny-elicitation-actions" justify="end" gap="2">
              <Button
                type="button"
                variant="soft"
                color="gray"
                disabled={!canDecline}
                aria-busy={pending === "decline" || undefined}
                onClick={() => void respond("decline")}
              >
                Decline
              </Button>
              <Button type="submit" disabled={!canAccept} aria-busy={pending === "accept" || undefined}>
                Submit
              </Button>
            </Flex>
          </Flex>
        </form>
      )}
    </Card>
  );
}

function Message({ item }: { item: ElicitationItem }) {
  return (
    <Flex direction="column" gap="1">
      {item.origin?.agentName && (
        <Text className="cdny-elicitation-origin" size="1" color="gray" weight="medium">
          {item.origin.agentName}
        </Text>
      )}
      {item.tool?.name && (
        <Text size="1" color="gray">
          {item.tool.name} needs your input
        </Text>
      )}
      <Text className="cdny-elicitation-message" as="p" size="2" weight="medium">
        {item.elicitation.message}
      </Text>
    </Flex>
  );
}

function Answer({ fields, response }: { fields: ElicitationField[]; response: WidgetElicitationResponse | null }) {
  if (response?.action === "WIDGET_ELICITATION_ACTION_DECLINE") {
    return (
      <Text className="cdny-elicitation-notice" size="2" color="gray">
        You declined this request.
      </Text>
    );
  }
  if (response?.action === "WIDGET_ELICITATION_ACTION_CANCEL") {
    return (
      <Text className="cdny-elicitation-notice" size="2" color="gray">
        You dismissed this request.
      </Text>
    );
  }
  const content = response?.content ?? {};
  const byName = new Map(fields.map((field) => [field.name, field]));
  // Schema order first, then anything submitted that the schema does not name.
  const names = [
    ...fields.map((field) => field.name).filter((name) => name in content),
    ...Object.keys(content).filter((name) => !byName.has(name)),
  ];
  if (names.length === 0) {
    return (
      <Text className="cdny-elicitation-notice" size="2" color="gray">
        You confirmed this request.
      </Text>
    );
  }
  return (
    <dl className="cdny-elicitation-answer">
      {names.map((name) => (
        <Flex key={name} direction="column" asChild>
          <div>
            <Text as="div" size="1" color="gray" asChild>
              <dt>{byName.get(name)?.label ?? name}</dt>
            </Text>
            <Text as="div" size="2" asChild>
              <dd>{formatElicitationValue(byName.get(name), content[name])}</dd>
            </Text>
          </div>
        </Flex>
      ))}
    </dl>
  );
}

interface FieldProps {
  field: ElicitationField;
  value: string | boolean | string[] | undefined;
  error?: string;
  disabled: boolean;
  onChange: (value: string | boolean | string[]) => void;
}

function Field({ field, value, error, disabled, onChange }: FieldProps) {
  const id = useId();
  const helpId = `${id}-help`;
  const errorId = `${id}-error`;
  const describedBy = [field.description ? helpId : null, error ? errorId : null].filter(Boolean).join(" ") || undefined;
  const label = (
    <>
      {field.label}
      {field.required && (
        <Text color="red" aria-hidden="true">
          {" *"}
        </Text>
      )}
    </>
  );

  let control;
  if (field.control === "checkbox") {
    control = (
      <Text as="label" size="2">
        <Flex gap="2" align="center">
          <Checkbox
            checked={value === true}
            disabled={disabled}
            aria-required={field.required || undefined}
            aria-invalid={error ? true : undefined}
            aria-describedby={describedBy}
            onCheckedChange={(checked) => onChange(checked === true)}
          />
          <span>{label}</span>
        </Flex>
      </Text>
    );
  } else if (field.control === "multiselect") {
    control = (
      <CheckboxGroup.Root
        value={Array.isArray(value) ? value : []}
        disabled={disabled}
        aria-labelledby={id}
        aria-required={field.required || undefined}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        onValueChange={onChange}
      >
        {(field.options ?? []).map((option) => (
          <CheckboxGroup.Item key={option.value} value={option.value}>
            {option.label}
          </CheckboxGroup.Item>
        ))}
      </CheckboxGroup.Root>
    );
  } else if (field.control === "select") {
    control = (
      <Select.Root
        value={typeof value === "string" ? value : ""}
        disabled={disabled}
        required={field.required}
        name={field.name}
        onValueChange={onChange}
      >
        <Select.Trigger
          id={id}
          placeholder="Select…"
          aria-required={field.required || undefined}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
        />
        <Select.Content>
          {(field.options ?? []).map((option) => (
            <Select.Item key={option.value} value={option.value}>
              {option.label}
            </Select.Item>
          ))}
        </Select.Content>
      </Select.Root>
    );
  } else {
    control = (
      <TextField.Root
        id={id}
        type={field.inputType ?? "text"}
        value={typeof value === "string" ? value : ""}
        disabled={disabled}
        required={field.required}
        minLength={field.minLength}
        maxLength={field.maxLength}
        min={field.minimum}
        max={field.maximum}
        step={field.control === "number" ? (field.integer ? 1 : "any") : undefined}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  }

  return (
    <Flex className="cdny-elicitation-field" direction="column" gap="1" data-field={field.name}>
      {field.control === "multiselect" ? (
        <Text as="div" id={id} size="2" weight="medium">
          {label}
        </Text>
      ) : (
        field.control !== "checkbox" && (
          <Text as="label" size="2" weight="medium" htmlFor={id}>
            {label}
          </Text>
        )
      )}
      {control}
      {field.description && (
        <Text id={helpId} size="1" color="gray">
          {field.description}
        </Text>
      )}
      {error && (
        <Text id={errorId} className="cdny-elicitation-field-error" size="1" color="red" role="alert">
          {error}
        </Text>
      )}
    </Flex>
  );
}
