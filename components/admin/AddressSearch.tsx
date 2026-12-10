"use client"

// components/admin/AddressSearch.tsx
//
// Address search for the job forms, on Google's current Places API ("Places
// API (New)": AutocompleteSuggestion + Place.fetchFields).
//
// It replaces google.maps.places.Autocomplete, which Google stopped offering
// to new customers on 1 March 2025 and which the live key was refused for
// (live test, 10 Dec 2026). The key needs "Places API (New)" enabled on the
// project and allowed in the key's API restrictions, as well as "Maps
// JavaScript API".
//
// If the key is missing or refused, this is a plain text box: the address is
// still saved, and a job without coordinates is anchored by its first
// sign-in (app/api/signin/route.ts). Search is a help, never a gate.

import { useEffect, useRef, useState } from "react"

export type PickedAddress = { address: string; lat: number | null; lng: number | null }

let loading: Promise<any> | null = null

function loadPlaces(key: string): Promise<any> {
  if (loading) return loading
  loading = new Promise((resolve, reject) => {
    const w = window as any
    if (w.google?.maps?.importLibrary) { resolve(w.google.maps.importLibrary("places")); return }
    // The dashboard loads the same script for its maps. Wait for that one
    // rather than loading Google twice.
    if (document.getElementById("gmaps")) {
      const started = Date.now()
      const t = setInterval(() => {
        const g = (window as any).google
        if (g?.maps?.importLibrary) { clearInterval(t); resolve(g.maps.importLibrary("places")) }
        else if (Date.now() - started > 15_000) { clearInterval(t); reject(new Error("maps did not load")) }
      }, 100)
      return
    }
    const s = document.createElement("script")
    s.id = "gmaps"
    s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&loading=async&v=weekly`
    s.async = true
    s.onload = () => {
      const g = (window as any).google
      if (g?.maps?.importLibrary) resolve(g.maps.importLibrary("places"))
      else reject(new Error("maps did not load"))
    }
    s.onerror = () => reject(new Error("maps did not load"))
    document.head.appendChild(s)
  }).catch(err => { loading = null; throw err })
  return loading
}

export default function AddressSearch({
  value,
  onType,
  onPick,
  className,
  placeholder = "Start typing, then pick from the list",
}: {
  value: string
  onType: (text: string) => void
  onPick: (picked: PickedAddress) => void
  className?: string
  placeholder?: string
}) {
  const key = process.env.NEXT_PUBLIC_GOOGLE_MAPS_KEY
  const [places, setPlaces] = useState<any>(null)
  const [options, setOptions] = useState<Array<{ text: string; prediction: any }>>([])
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const session = useRef<any>(null)
  const seq = useRef(0)
  const typed = useRef(false)

  useEffect(() => {
    if (!key) return
    let live = true
    loadPlaces(key).then(lib => { if (live) setPlaces(lib) }).catch(() => {})
    return () => { live = false }
  }, [key])

  useEffect(() => {
    if (!places || !typed.current) return
    const text = value.trim()
    if (text.length < 3) { setOptions([]); return }
    const mine = ++seq.current
    const t = setTimeout(async () => {
      try {
        if (!session.current) session.current = new places.AutocompleteSessionToken()
        const { suggestions } = await places.AutocompleteSuggestion.fetchAutocompleteSuggestions({
          input: text,
          sessionToken: session.current,
          includedRegionCodes: ["gb", "ie"],
        })
        if (mine !== seq.current) return
        const next = (suggestions || [])
          .filter((s: any) => s.placePrediction)
          .slice(0, 5)
          .map((s: any) => ({ text: s.placePrediction.text.toString(), prediction: s.placePrediction }))
        setOptions(next)
        setActive(-1)
        setOpen(next.length > 0)
      } catch {
        // Refused key, quota, offline: stay a plain text box.
        if (mine === seq.current) { setOptions([]); setOpen(false) }
      }
    }, 250)
    return () => clearTimeout(t)
  }, [value, places])

  async function choose(i: number) {
    const o = options[i]
    if (!o) return
    setOpen(false)
    setOptions([])
    typed.current = false
    onType(o.text)
    try {
      const place = o.prediction.toPlace()
      await place.fetchFields({ fields: ["formattedAddress", "location"] })
      session.current = null
      onPick({
        address: place.formattedAddress || o.text,
        lat: place.location ? place.location.lat() : null,
        lng: place.location ? place.location.lng() : null,
      })
    } catch {
      onPick({ address: o.text, lat: null, lng: null })
    }
  }

  return (
    <div className="relative">
      <input
        value={value}
        onChange={e => { typed.current = true; onType(e.target.value) }}
        onFocus={() => setOpen(options.length > 0)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={e => {
          if (!open || options.length === 0) return
          if (e.key === "ArrowDown") { e.preventDefault(); setActive(a => Math.min(a + 1, options.length - 1)) }
          else if (e.key === "ArrowUp") { e.preventDefault(); setActive(a => Math.max(a - 1, 0)) }
          else if (e.key === "Enter" && active >= 0) { e.preventDefault(); choose(active) }
          else if (e.key === "Escape") setOpen(false)
        }}
        placeholder={placeholder}
        autoComplete="off"
        role="combobox"
        aria-expanded={open}
        aria-autocomplete="list"
        data-testid="address-search"
        className={className}
      />
      {open && options.length > 0 && (
        <ul role="listbox" className="absolute z-50 mt-1 w-full rounded-md border border-gray-200 bg-white shadow-lg text-sm overflow-hidden">
          {options.map((o, i) => (
            <li
              key={o.text + i}
              role="option"
              aria-selected={i === active}
              onMouseDown={e => { e.preventDefault(); choose(i) }}
              onMouseEnter={() => setActive(i)}
              className={"px-3 py-2 cursor-pointer " + (i === active ? "bg-gray-100" : "")}
            >
              {o.text}
            </li>
          ))}
          <li className="px-3 py-1 text-[10px] text-gray-400 text-right" aria-hidden="true">powered by Google</li>
        </ul>
      )}
    </div>
  )
}
