/**
 * Webhook payloads shaped like the examples in Meta's webhook reference
 * (messages, smb_message_echoes, smb_app_state_sync, history), trimmed to the
 * fields the adapter reads. Numbers and ids are invented.
 */

export const PHONE_ID = "106540352242922";
export const BUSINESS = "15550783881";
export const CLIENT = "60123456789";
export const T0 = 1_793_500_000; // seconds, as Meta sends them

const wrap = (field: string, value: Record<string, unknown>) => ({
  object: "whatsapp_business_account",
  entry: [
    {
      id: "102290129340398",
      changes: [
        {
          field,
          value: {
            messaging_product: "whatsapp",
            metadata: { display_phone_number: BUSINESS, phone_number_id: PHONE_ID },
            ...value,
          },
        },
      ],
    },
  ],
});

/** A client's messages: one of every kind the adapter must keep or drop. */
export const incoming = wrap("messages", {
  contacts: [{ profile: { name: "Mei Ling" }, wa_id: CLIENT }],
  messages: [
    { from: CLIENT, id: "wamid.TEXT", timestamp: String(T0), type: "text", text: { body: "  Can we review my bond fund?  " } },
    { from: CLIENT, id: "wamid.CAPTION", timestamp: String(T0 + 60), type: "image", image: { id: "m1", caption: "This statement", mime_type: "image/jpeg" } },
    { from: CLIENT, id: "wamid.BAREIMG", timestamp: String(T0 + 61), type: "image", image: { id: "m2", mime_type: "image/jpeg" } },
    { from: CLIENT, id: "wamid.STICKER", timestamp: String(T0 + 62), type: "sticker", sticker: { id: "m3" } },
    { from: CLIENT, id: "wamid.REACT", timestamp: String(T0 + 63), type: "reaction", reaction: { message_id: "wamid.X", emoji: "👍" } },
    { from: CLIENT, id: "wamid.BUTTON", timestamp: String(T0 + 64), type: "button", button: { text: "Yes, call me" } },
    { from: CLIENT, id: "wamid.LIST", timestamp: String(T0 + 65), type: "interactive", interactive: { type: "list_reply", list_reply: { title: "Option A" } } },
    {
      from: CLIENT, id: "wamid.UNSUP", timestamp: String(T0 + 66), type: "unsupported",
      errors: [{ code: 131051, title: "Message type unknown" }], unsupported: { type: "edit" },
    },
    { from: CLIENT, id: "wamid.VOICE", timestamp: String(T0 + 67), type: "audio", audio: { id: "media.VOICE", mime_type: "audio/ogg; codecs=opus", voice: true } },
    { from: CLIENT, id: "wamid.AUDIOFILE", timestamp: String(T0 + 68), type: "audio", audio: { id: "media.FILE", mime_type: "audio/mpeg", voice: false } },
  ],
});

/** A delivery status: never a message. */
export const failedStatus = wrap("messages", {
  statuses: [
    {
      id: "wamid.OUT", status: "failed", timestamp: String(T0 + 100), recipient_id: CLIENT,
      errors: [{ code: 131047, title: "Re-engagement message", message: "Re-engagement message" }],
    },
  ],
});

/** The advisor typing in the WhatsApp Business app. */
export const echo = wrap("smb_message_echoes", {
  message_echoes: [
    { from: BUSINESS, to: CLIENT, id: "wamid.ECHO", timestamp: T0 + 120, type: "text", text: { body: "Sure, Thursday works" } },
    { from: BUSINESS, to: CLIENT, id: "wamid.REVOKE", timestamp: T0 + 121, type: "revoke", revoke: { original_message_id: "wamid.ECHO" } },
  ],
});

export const contacts = wrap("smb_app_state_sync", {
  state_sync: [
    { type: "contact", contact: { full_name: "Mei Ling Tan", first_name: "Mei Ling", phone_number: CLIENT }, action: "add", metadata: { timestamp: String(T0) } },
    { type: "contact", contact: { phone_number: "60199999999" }, action: "remove", metadata: { timestamp: String(T0) } },
  ],
});

/** Two history chunks, delivered out of order, with media placeholders mixed in. */
export const historyLate = wrap("history", {
  history: [
    {
      metadata: { phase: 1, chunk_order: 2, progress: 80 },
      threads: [
        {
          id: CLIENT,
          messages: [
            { from: CLIENT, id: "wamid.H3", timestamp: String(T0 - 3 * 86_400), type: "text", text: { body: "Thanks for the update" }, history_context: { status: "READ" } },
            { from: BUSINESS, to: CLIENT, id: "wamid.H4", timestamp: String(T0 - 2 * 86_400), type: "text", text: { body: "Fund statement attached" }, history_context: { status: "DELIVERED" } },
            { from: CLIENT, id: "wamid.H5", timestamp: String(T0 - 2 * 86_400 + 10), type: "media_placeholder" },
          ],
        },
      ],
    },
  ],
});

export const historyEarly = wrap("history", {
  history: [
    {
      metadata: { phase: 1, chunk_order: 1, progress: 40 },
      threads: [
        {
          id: CLIENT,
          messages: [
            { from: BUSINESS, to: CLIENT, id: "wamid.H1", timestamp: String(T0 - 60 * 86_400), type: "text", text: { body: "Your fund matured today" } },
            { from: CLIENT, id: "wamid.H2", timestamp: String(T0 - 59 * 86_400), type: "text", text: { body: "What are my options?" } },
          ],
        },
      ],
    },
  ],
});

export const historyDeclined = wrap("history", {
  history: [
    {
      errors: [
        {
          code: 2593109,
          title: "History sync is turned off by the business from the WhatsApp Business App",
          message: "History sync is turned off by the business from the WhatsApp Business App",
        },
      ],
    },
  ],
});

/** A payload for another number on the same app. */
export const otherNumber = {
  object: "whatsapp_business_account",
  entry: [
    {
      id: "x",
      changes: [
        {
          field: "messages",
          value: {
            metadata: { display_phone_number: "1555000", phone_number_id: "999" },
            messages: [{ from: CLIENT, id: "wamid.OTHER", timestamp: String(T0), type: "text", text: { body: "not for us" } }],
          },
        },
      ],
    },
  ],
};
