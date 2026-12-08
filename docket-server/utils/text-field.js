// Checks one free-text field from a request body: it must be a string (when
// given) and no longer than its limit once trimmed. Without this a number or
// an object crashes on .trim() and returns a 500, and any field could be as
// large as the whole request body.
//
// Returns { value } with the trimmed string, or null when the field is
// missing or blank, or { error } with a message that names the field. A
// required field that is missing or blank gets `${name} is required`.
//
// Lengths count UTF-16 code units, the same as a form's maxlength
// attribute, so the client and the server agree on what fits.

// The limits the ticket forms share (see client/ticket.html,
// client/agent-dashboard.html and client/portal.html).
const TICKET_TEXT_LIMITS = {
  subject: 200,
  description: 10000,
  resolution_summary: 5000,
  escalation_reason: 5000,
  csat_comment: 2000,
  escalated_to: 120,
  affected_service: 120
};

function textField(body, name, { required = false, max } = {}) {
  const raw = body ? body[name] : undefined;

  if (raw != null && typeof raw !== 'string') {
    return { error: `${name} must be a string` };
  }

  const value = raw ? raw.trim() : '';
  if (!value) {
    return required ? { error: `${name} is required` } : { value: null };
  }
  if (max != null && value.length > max) {
    return { error: `${name} must be at most ${max} characters` };
  }
  return { value };
}

// Checks several fields at once against TICKET_TEXT_LIMITS. Returns
// { values } keyed by field name, or the first { error }.
function ticketTextFields(body, fields) {
  const values = {};
  for (const [name, options] of Object.entries(fields)) {
    const result = textField(body, name, { ...options, max: TICKET_TEXT_LIMITS[name] });
    if (result.error) return { error: result.error };
    values[name] = result.value;
  }
  return { values };
}

module.exports = { textField, ticketTextFields, TICKET_TEXT_LIMITS };
