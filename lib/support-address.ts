// lib/support-address.ts
//
// The address a customer is told to write to for help. Never a person's own
// inbox (owner's decision, 10 Dec 2026). Safe in client components: it is a
// public contact detail. The server-side equivalent is getSupportContacts()
// in lib/support.ts, which reads SUPPORT_EMAIL and defaults to the same.
export const SUPPORT_ADDRESS = process.env.NEXT_PUBLIC_SUPPORT_EMAIL || "support@getvantro.com"
