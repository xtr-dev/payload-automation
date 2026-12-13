'use client'

import type { TextFieldClientComponent } from 'payload'

import { FieldDescription, FieldError, FieldLabel, useField, withCondition } from '@payloadcms/ui'
import React from 'react'

/**
 * The input of a trigger's Webhook Secret: Payload's text field with a
 * password input, so the secret is not readable on screen while it is typed.
 * `autoComplete="new-password"` keeps the browser from filling in a stored
 * password and from keeping the value in its form history.
 *
 * The markup and class names are those of Payload's own text field, which
 * gives the input the admin panel's styling without a stylesheet of its own.
 *
 * The value is part of the form like any other field's. While the form is
 * edited the admin panel sends its state to the server to validate it and
 * gets it back, the secret with it; that is how Payload's forms work for
 * every field, passwords of auth collections included. The secret travels to
 * the same server that receives it on save, and nothing stores it.
 */
const WebhookSecretInput: TextFieldClientComponent = ({ field, path: pathFromProps, readOnly }) => {
  const { admin: { description, placeholder } = {}, label, required } = field
  const { disabled, path, setValue, showError, value } = useField<string>({ potentiallyStalePath: pathFromProps })
  const isDisabled = Boolean(readOnly || disabled)

  return (
    <div className={['field-type', 'text', showError && 'error', isDisabled && 'read-only'].filter(Boolean).join(' ')}>
      <FieldLabel label={label} path={path} required={required} />
      <div className="field-type__wrap">
        <FieldError path={path} showError={showError} />
        <input
          autoComplete="new-password"
          disabled={isDisabled}
          id={`field-${path.replace(/\./g, '__')}`}
          name={path}
          onChange={(event) => setValue(event.target.value)}
          placeholder={typeof placeholder === 'string' ? placeholder : undefined}
          type="password"
          value={value || ''}
        />
      </div>
      <FieldDescription description={description} path={path} />
    </div>
  )
}

export const WebhookSecretField = withCondition(WebhookSecretInput)
