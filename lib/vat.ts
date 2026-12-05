// lib/vat.ts
// VAT on Vantro's own prices. Prices are before VAT and VAT is added on top
// (owner's decision, 5 Dec 2026); the UI says "+ VAT" (lib/billing VAT_NOTE).
//
// OFF until STRIPE_VAT_RATE_ID is set: the id of a 20% "exclusive" Tax Rate
// made once in the Stripe dashboard (Product catalogue > Tax rates). With it
// set, every paid-only checkout adds that rate to the line, asks for a billing
// address, and offers an optional box for the customer's VAT number so it is
// printed on their invoice. Without it, checkout is exactly as before.

export function vatRateId(): string | null {
  const id = process.env.STRIPE_VAT_RATE_ID
  return id && /^txr_[A-Za-z0-9]+$/.test(id) ? id : null
}

/** Extra Checkout fields for VAT. `existingCustomer` when the session names a customer id. */
export function vatCheckoutFields(existingCustomer: boolean): Record<string, unknown> {
  if (!vatRateId()) return {}
  return {
    billing_address_collection: "required",
    tax_id_collection: { enabled: true },
    // Stripe requires this when collecting a VAT number for an existing customer.
    ...(existingCustomer ? { customer_update: { name: "auto", address: "auto" } } : {}),
  }
}

/** Tax rates for one Checkout line item. */
export function vatLineRates(): { tax_rates?: string[] } {
  const id = vatRateId()
  return id ? { tax_rates: [id] } : {}
}
