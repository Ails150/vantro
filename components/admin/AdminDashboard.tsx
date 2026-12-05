"use client"
import { playableVideoUrl } from "@/lib/stream-videos"
import MemberSchedule from "@/components/admin/MemberSchedule"
import PayrollTab from "@/components/admin/PayrollTab"
import { EmailAlertPrefs } from "@/components/admin/EmailAlertPrefs"
import { SubcontractorsSection } from "@/components/admin/SubcontractorsSection"
import ApprovalsTab from "@/components/admin/ApprovalsTab"
import AuditTab from './AuditTab'
import MapTab from './MapTab'
import DefectsTab from "@/components/admin/DefectsTab"
import DiaryInsights from "@/components/admin/DiaryInsights"
import WalkthroughsTab from "@/components/admin/WalkthroughsTab"
import JobProgressTab from "@/components/admin/JobProgressTab"
import AnalyticsTab from "@/components/admin/AnalyticsTab"
import ComplianceTab from "@/components/admin/ComplianceTab"
import ToolboxTalksTab from "@/components/admin/ToolboxTalksTab"
import RamsTab from "@/components/admin/RamsTab"
import IncidentsTab from "@/components/admin/IncidentsTab"
import RetentionTab from "@/components/admin/RetentionTab"
import VariationsTab from "@/components/admin/VariationsTab"
import VerticalPrompt from "@/components/admin/VerticalPrompt"
import JobRetentionCard from "@/components/admin/JobRetentionCard"
import JobSchemeCard from "@/components/admin/JobSchemeCard"
import SchemeAttentionPanel from "@/components/admin/SchemeAttentionPanel"
import TeamRateField from "@/components/admin/TeamRateField"
import WorkerDataRights from "@/components/admin/WorkerDataRights"
import SettingsTab from "@/components/admin/SettingsTab"
import ScheduleTab from "@/components/admin/ScheduleTab"
import CalendarTab from "@/components/admin/CalendarTab" // calendar_tab_marker
import SupportTab from "@/components/admin/SupportTab"
import React, { useState, useEffect, useRef, useMemo, useCallback } from "react"
import { createClient } from "@/lib/supabase/client"
import { useRouter } from "next/navigation"
import PaywallOverlay from '@/components/billing/PaywallOverlay' // paywall_wired_v2
import SitesTab from "./SitesTab"
import { adminNavGroups, tabBadge, DEFAULT_TAB, type AdminTab, type TabBadgeCounts } from "./nav/tabs"
import AdminShell from "./AdminShell"
import DashboardTab from "./tabs/DashboardTab"
import { can, canSeeTab, toPlan } from "@/lib/plan"
import { retentionLabel, retentionState } from "@/lib/retention-policy"
import { type SupportContacts } from "@/lib/support"
import { useNow } from "@/components/ui/useNow"
import BillingTab from "./tabs/BillingTab"
import { motion } from "framer-motion"
import { Button } from "@/components/ui/Button"
import { EmptyState } from "@/components/ui/EmptyState"
import { PageTransition, PageHeader, Section } from "@/components/ui/Page"
import { listVariants, itemVariants } from "@/components/ui/motion"
import { filterTabsByVertical, isTabVisible, toVertical } from "@/lib/vertical"
import TradesTab from "./TradesTab"
import TradeMultiSelect from "./TradeMultiSelect"
import CsvImportModal from "./CsvImportModal"
import PayrollExportModal from "./PayrollExportModal"
import SettingsMenu from "./SettingsMenu"
import { analyzeAllJobs, jobsNeedingAttention, summarizeJobStaffing } from "@/lib/staffing"
import { GEOFENCE_RADIUS_OPTIONS } from "@/lib/geofence"
import { FIELD_FOREMAN_SUBBIE, isFieldOrSupervisor, isFieldRole } from '@/lib/roles'

import { formatIn } from "@/lib/format-time"
// Parse lat/lng out of a pasted Google Maps link or a raw "lat,lng" / "lat lng" string.
function parseCoordsFromInput(raw: string): { lat: number; lng: number } | null {
  const s = (raw || "").trim()
  if (!s) return null
  const inRange = (lat: number, lng: number) =>
    Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180
  // Plain "lat,lng" or "lat lng"
  const plain = s.match(/^(-?\d{1,3}(?:\.\d+)?)\s*[,\s]\s*(-?\d{1,3}(?:\.\d+)?)$/)
  if (plain) {
    const lat = parseFloat(plain[1]); const lng = parseFloat(plain[2])
    if (inRange(lat, lng)) return { lat, lng }
  }
  // Google Maps link: @lat,lng  or  ?q=lat,lng / &q=lat,lng
  if (/maps\.app\.goo\.gl|google\.[^/]*\/maps|goo\.gl\/maps/i.test(s)) {
    const at = s.match(/@(-?\d{1,3}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)/)
    if (at) { const lat = parseFloat(at[1]); const lng = parseFloat(at[2]); if (inRange(lat, lng)) return { lat, lng } }
    const q = s.match(/[?&]q=(-?\d{1,3}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)/)
    if (q) { const lat = parseFloat(q[1]); const lng = parseFloat(q[2]); if (inRange(lat, lng)) return { lat, lng } }
  }
  // Fallback: first "lat,lng" pair anywhere in the string
  const any = s.match(/(-?\d{1,3}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)/)
  if (any) { const lat = parseFloat(any[1]); const lng = parseFloat(any[2]); if (inRange(lat, lng)) return { lat, lng } }
  return null
}

interface Props {
  user: any; userData: any; company: any; jobs: any[]; signins: any[]; alerts: any[]
  pendingQA: any[]; teamMembers: any[]; jobAssignments: any[]
  checklistTemplates: any[]; diaryEntries: any[]; resolvedAlerts: any[]; defaultTab: string; trialExpiredAndUnpaid?: boolean
  /** Read from env on the server -- this component cannot read it itself. */
  support: SupportContacts
  /** Server render timestamp. Every relative time below is measured from it. */
  serverNow: number
  /**
   * How many working-hours patterns exist. Setup used to refuse to finish
   * without one; Today asks for them instead, which needs the count.
   */
  schedulesCount?: number
  /** Certass and FENSA. Only companies in SCHEME_SIM_COMPANIES see any of it. */
  schemesEnabled?: boolean
}

/**
 * Tabs gated by plan in the nav. Only tabs that are new -- see the comment at
 * the filter below for why the older ones are not in this list.
 */
const NEW_GATED_TABS = new Set(["retention", "variations"])

export default function AdminDashboard({ user, userData, company, jobs, signins, alerts, pendingQA, teamMembers, jobAssignments, checklistTemplates, diaryEntries, resolvedAlerts, defaultTab, trialExpiredAndUnpaid, support, serverNow, schedulesCount = 0, schemesEnabled = false }: Props) {
  // One clock for the whole dashboard. It reads `serverNow` on the first
  // render -- matching the server HTML exactly -- then switches to the real
  // clock after hydration and ticks once a minute.
  const nowMs = useNow(serverNow)
  // Which tabs this company sees. The nav arrays are data in nav/tabs.ts and
  // the hide list is data in lib/vertical.ts, so the render below stays a map
  // over an array and nothing here knows why a tab is missing.
  const vertical = toVertical(company?.vertical)
  const companyPlan = toPlan(company?.plan)
  // Groups keep their shape; only the items inside are filtered. A group that
  // ends up empty for a vertical is dropped rather than rendered as a heading
  // with nothing under it.
  const visibleGroups = useMemo(
    () =>
      adminNavGroups
        .map(g => ({
          ...g,
          items: filterTabsByVertical(g.items, vertical)
            // Plan gate, applied to Retention only.
            //
            // canSeeTab() has always known which feature unlocks which tab, but
            // nothing called it -- the nav filtered by vertical alone. Turning
            // it on for the whole list here would newly hide Payroll, Diary,
            // Audit and four others from every company below Suite, which is a
            // real product decision and not one that belongs in a commit about
            // retention. Retention is gated because it is new: nobody can lose
            // a tab they have never seen.
            //
            // Variations joins it on the same terms: new, Suite-only, and never
            // shown to anyone below Suite before.
            .filter(t => !NEW_GATED_TABS.has(t.id) || canSeeTab(companyPlan, t.id)),
        }))
        .filter(g => g.items.length > 0),
    [vertical, companyPlan],
  )

  // A hidden tab must never reach activeTab: its nav entry is gone, so there
  // would be no way back out of it. Each of the four ways in is filtered here
  // rather than corrected afterwards -- ?tab=, the stored tab, the navigate
  // event, and switchTab below.
  const [activeTab, setActiveTab] = useState(() => isTabVisible(defaultTab, vertical) ? defaultTab : DEFAULT_TAB)
  // optimistic-assign-2026-05-20 - mirror jobAssignments prop in local state so pill toggles instantly
  const [localAssignments, setLocalAssignments] = useState<any[]>(jobAssignments)
  // Sync from server when prop updates (router.refresh, page nav, etc)
  useEffect(() => { setLocalAssignments(jobAssignments) }, [jobAssignments])
  useEffect(() => {
    const handler = (e: any) => {
      if (e?.detail?.tab && isTabVisible(e.detail.tab, vertical)) setActiveTab(e.detail.tab)
    }
    window.addEventListener("vantro:navigate-tab", handler)
    return () => window.removeEventListener("vantro:navigate-tab", handler)
  }, [vertical])
  useEffect(() => {
    try {
      // A tab stored before the company's vertical changed can be one this
      // company no longer has. Ignore it and stay on the default.
      const stored = localStorage.getItem("vantro_tab")
      if (stored && isTabVisible(stored, vertical)) setActiveTab(stored)
    } catch {}
  }, [vertical])
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  // One record keyed by group, rather than a boolean per group, so adding a
  // zone to nav/tabs.ts needs no new state here. Setup starts collapsed
  // because onboarding is a one-off; the stored value wins once set.
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(adminNavGroups.map(g => [g.key, !g.defaultCollapsed])),
  )
  useEffect(() => {
    try {
      const raw = localStorage.getItem("vantro_nav_groups")
      if (raw) setExpandedGroups(prev => ({ ...prev, ...JSON.parse(raw) }))
    } catch {}
  }, [])
  const toggleGroup = useCallback((key: string) => {
    setExpandedGroups(prev => {
      const next = { ...prev, [key]: prev[key] === false }
      try { localStorage.setItem("vantro_nav_groups", JSON.stringify(next)) } catch {}
      return next
    })
  }, [])
  useEffect(() => {
    try {
      const stored = localStorage.getItem("vantro_sidebar_collapsed")
      if (stored === "1") setSidebarCollapsed(true)
      if (window.innerWidth < 768) setSidebarCollapsed(true)
    } catch {}
  }, [])
  useEffect(() => {
    try { localStorage.setItem("vantro_sidebar_collapsed", sidebarCollapsed ? "1" : "0") } catch {}
  }, [sidebarCollapsed])
  useEffect(() => {
    function onResize() { if (window.innerWidth < 768) setSidebarCollapsed(true) }
    window.addEventListener("resize", onResize)
    return () => window.removeEventListener("resize", onResize)
  }, [])
  const [showAddJob, setShowAddJob] = useState(false)
  const [showPayrollExport, setShowPayrollExport] = useState(false)
  const [showJobsImport, setShowJobsImport] = useState(false)
  const [showAddMember, setShowAddMember] = useState(false)
  // csv_import_v1
  const [showCsvImport, setShowCsvImport] = useState(false)
  const [csvRows, setCsvRows] = useState<Array<{name:string; email:string; role:string}>>([])
  const [csvError, setCsvError] = useState<string>("")
  const [csvImporting, setCsvImporting] = useState(false)
  const [csvResults, setCsvResults] = useState<any>(null)
  const [showAddTemplate, setShowAddTemplate] = useState(false)
  const [showAddItem, setShowAddItem] = useState(null)
  const [assigningJobId, setAssigningJobId] = useState(null)
  const [jobFilter, setJobFilter] = useState("active")
  const [editingJobId, setEditingJobId] = useState(null)
  const [editJobName, setEditJobName] = useState("")
  const [editJobAddress, setEditJobAddress] = useState("")
  const companyDefaultStart = company?.default_start_time ? String(company.default_start_time).slice(0, 5) : "08:00"
  const companyDefaultSignOut = company?.default_sign_out_time ? String(company.default_sign_out_time).slice(0, 5) : "17:00"
  const [jobStartTime, setJobStartTime] = useState(companyDefaultStart)
  const [jobSignOutTime, setJobSignOutTime] = useState(companyDefaultSignOut)
  const [editJobSignOutTime, setEditJobSignOutTime] = useState("17:00")
  const [assigningAll, setAssigningAll] = useState(false)
  const [editJobStartTime, setEditJobStartTime] = useState("08:00")
  const [editJobTemplateId, setEditJobTemplateId] = useState("")
  const [jobName, setJobName] = useState("")
  const [jobAddress, setJobAddress] = useState("")
  const [jobDistanceKm, setJobDistanceKm] = useState("")
  const [editJobDistanceKm, setEditJobDistanceKm] = useState("")
  const [jobContractor, setJobContractor] = useState("")
  const [editJobContractor, setEditJobContractor] = useState("")
  const [jobGeofenceRadius, setJobGeofenceRadius] = useState("")
  const [editJobGeofenceRadius, setEditJobGeofenceRadius] = useState("")
  const [jobTemplateId, setJobTemplateId] = useState("")
  const [jobTemplateIds, setJobTemplateIds] = useState<string[]>([])
  const [jobAssignedMembers, setJobAssignedMembers] = useState<string[]>([])
  const [editJobAssignedMembers, setEditJobAssignedMembers] = useState<string[]>([])
  const [editJobTemplateIds, setEditJobTemplateIds] = useState<string[]>([])
  const [jobLat, setJobLat] = useState(null)
  const [jobLng, setJobLng] = useState(null)
  const [jobPlaceSelected, setJobPlaceSelected] = useState(false)
  const [jobMapsPaste, setJobMapsPaste] = useState("")
  const [jobMapsPasteStatus, setJobMapsPasteStatus] = useState<"" | "ok" | "fail">("")
  const [editJobMapsPaste, setEditJobMapsPaste] = useState("")
  const [editJobMapsPasteStatus, setEditJobMapsPasteStatus] = useState<"" | "ok" | "fail">("")
  const [editJobPlaceSelected, setEditJobPlaceSelected] = useState(false)
  const [editJobLat, setEditJobLat] = useState(null)
  const [editJobStatus, setEditJobStatus] = useState("")
  const [editJobLng, setEditJobLng] = useState(null)
  const addAddressRef = useRef(null)
  const editAddressRef = useRef(null)
  const editMapRef = useRef<any>(null)
  const editMapObj = useRef<any>(null)
  const editMarkerObj = useRef<any>(null)
  const editLatLngRef = useRef<{ lat: any; lng: any }>({ lat: null, lng: null })
  const [memberName, setMemberName] = useState("")
  const [memberEmail, setMemberEmail] = useState("")
  const [memberRole, setMemberRole] = useState("field")
  const [editingScheduleId, setEditingScheduleId] = useState<string|null>(null)
  const [scheduleSignIn, setScheduleSignIn] = useState("08:00")
  const [scheduleSignOut, setScheduleSignOut] = useState("17:00")
  const [scheduleDays, setScheduleDays] = useState<string[]>(["mon","tue","wed","thu","fri"])
  const [templateName, setTemplateName] = useState("")
  const [importingPdf, setImportingPdf] = useState(false)
  const checklistPdfRef = useRef<HTMLInputElement>(null)
  const [expandedTemplates, setExpandedTemplates] = useState<Set<string>>(new Set())
  const toggleTemplate = (id: string) => setExpandedTemplates(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n })
  const [templateFrequency, setTemplateFrequency] = useState("job")
  const [editingTemplateId, setEditingTemplateId] = useState<string|null>(null)
  const [editTemplateName, setEditTemplateName] = useState("")
  const [editTemplateFrequency, setEditTemplateFrequency] = useState("job")
  const [itemLabel, setItemLabel] = useState("")
  const [itemType, setItemType] = useState("tick")
  const [itemMandatory, setItemMandatory] = useState(false)
  const [itemPhoto, setItemPhoto] = useState(false)
  const [itemVideo, setItemVideo] = useState(false)
  const [itemFailNote, setItemFailNote] = useState(false)
  // ---- multi-trade v1 state (added by patch_trades_1_foundation) ----
  // trades_foundation_patched
  const [multiTradeEnabled, setMultiTradeEnabled] = useState(false)
  const [companyTrades, setCompanyTrades] = useState<Array<{ trade_key: string; label: string; enabled: boolean }>>([])
  const [openIncidents, setOpenIncidents] = useState<any[]>([])
  const [retentionJobs, setRetentionJobs] = useState<any[]>([])
  const [captured, setCaptured] = useState<{ pence: number; sentence: string } | null>(null)
  // "What does your team do?" used to be step one of setup. It is asked here
  // instead, on the first screen whose wording depends on the answer, and only
  // when nobody has actually answered it -- the column always has a value.
  const [verticalAnswered, setVerticalAnswered] = useState<boolean>(!!company?.vertical_set_at)

  // Open incidents, for the Today pin. Loaded here rather than inside the tab
  // because the whole point is that they are visible without opening the tab:
  // an unclosed hazard should not be something you have to go and look for.
  useEffect(() => {
    let cancelled = false
    const load = () => {
      fetch("/api/admin/incidents?status=open")
        .then(r => (r.ok ? r.json() : null))
        .then(d => { if (d && !cancelled) setOpenIncidents(d.incidents || []) })
        .catch(() => {})
    }
    load()
    const t = setInterval(load, 120000)
    return () => { cancelled = true; clearInterval(t) }
  }, [])

  // Retention claims that need chasing, for the Today pin.
  //
  // Loaded once rather than on an interval, unlike incidents: a claim date
  // moves by one day per day, so re-polling it every two minutes would buy
  // nothing. A 402 here is normal and silent -- the endpoint is Suite-only and
  // this component renders for every plan.
  useEffect(() => {
    let cancelled = false
    fetch("/api/admin/retention")
      .then(r => (r.ok ? r.json() : null))
      .then(d => { if (d && !cancelled) setRetentionJobs(d.jobs || []) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  // Captured this month, for the one line on Today. Once per load, like
  // retention: it moves when somebody approves or applies for something, not
  // by the minute. Refused below Suite and for non-owners, silently.
  useEffect(() => {
    let cancelled = false
    fetch("/api/admin/captured")
      .then(r => (r.ok ? r.json() : null))
      .then(d => { if (d && !cancelled) setCaptured({ pence: d.pence, sentence: d.sentence }) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  // Team tab filters
  const [teamSearch, setTeamSearch] = useState("")
  const [teamRoleFilter, setTeamRoleFilter] = useState<string>("all")
  const [teamTradeFilter, setTeamTradeFilter] = useState<string>("all")
  const [teamStatusFilter, setTeamStatusFilter] = useState<"all" | "active" | "inactive">("all")
  const [openMenuMemberId, setOpenMenuMemberId] = useState<string | null>(null)
  const [jobRequiredTrades, setJobRequiredTrades] = useState<string[]>([])
  const [editJobRequiredTrades, setEditJobRequiredTrades] = useState<string[]>([])
  const [memberTrades, setMemberTrades] = useState<string[]>([])
  const [memberSubcontractorId, setMemberSubcontractorId] = useState<string>("")
  const [portalSubs, setPortalSubs] = useState<Array<{id:string;name:string}>>([])
  useEffect(() => {
    fetch("/api/admin/subcontractors").then(r => r.json()).then(d => {
      const list = (d.subcontractors || []).filter((s: any) => s.portal_enabled && s.active).map((s: any) => ({ id: s.id, name: s.name }))
      setPortalSubs(list)
    }).catch(() => {})
  }, [])
  const [itemTrade, setItemTrade] = useState<string>("")

  // Fetch multi-trade state once on mount
  useEffect(() => {
    let cancelled = false
    fetch("/api/admin/trades", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled || !data) return
        setMultiTradeEnabled(!!data.multi_trade_enabled)
        setCompanyTrades(Array.isArray(data.trades) ? data.trades : [])
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])
  const [saving, setSaving] = useState(false)
  const [resolvingAlert, setResolvingAlert] = useState<string|null>(null)
  const [alertFilter, setAlertFilter] = useState<'all'|'blocker'|'issue'|'today'|'7d'|'30d'>('all')
  const [showResolved, setShowResolved] = useState(false)
  const [expandedJobGroups, setExpandedJobGroups] = useState<Set<string>>(new Set())
  const [diaryFilter, setDiaryFilter] = useState<'all'|'blocker'|'issue'|'variation'|'photos'|'videos'|'today'|'7d'|'30d'>('all')
  const [diaryJobFilter, setDiaryJobFilter] = useState('all')
  const [diarySearch, setDiarySearch] = useState('')
  const [resolutionNote, setResolutionNote] = useState("")
  const [replyingDiary, setReplyingDiary] = useState<string|null>(null)
  const [lightboxUrl, setLightboxUrl] = useState<string|null>(null)
  const [diaryReply, setDiaryReply] = useState("")
  const [replySending, setReplySending] = useState(false)
  const [localReplies, setLocalReplies] = useState<Record<string, string>>({})
  const [invitingJobId, setInvitingJobId] = useState<string|null>(null)
  const [inviteName, setInviteName] = useState("")
  const [inviteEmail, setInviteEmail] = useState("")
  const [inviteSending, setInviteSending] = useState(false)
  const [toast, setToast] = useState<{message: string; type: string} | null>(null)

  function showToast(message: string, type: string = "info") {
    setToast({ message, type })
    setTimeout(() => setToast(null), 5000)
  }
  const [liveAlerts, setLiveAlerts] = useState<any[]>(alerts)
  const prevAlertCount = useRef(alerts.length)

  useEffect(() => {
    setLiveAlerts(alerts)
  }, [alerts])

  useEffect(() => {
    const interval = setInterval(async () => {
      const res = await fetch("/api/admin/alerts?all=true")
      if (res.ok) {
        const data = await res.json()
        const newAlerts = data.alerts || []
        if (newAlerts.length > prevAlertCount.current) {
          // New alert arrived - show toast
          const newest = newAlerts[0]
          showToast(
            (newest?.alert_type === "blocker" ? "BLOCKER" : "ISSUE") + " - " + (newest?.jobs?.name || "Unknown job") + (newest?.jobs?.name || "Job") + ": " + newest?.message,
            newest?.alert_type === "blocker" ? "blocker" : "issue"
          )
          // Play sound: two-tone chime. Each tone needs its own oscillator
          // because Web Audio API does not allow restarting a stopped one.
          try {
            const ctx = new (window.AudioContext || (window as any).webkitAudioContext)()
            const playBeep = (freq: number, startOffset: number, duration: number) => {
              const osc = ctx.createOscillator()
              const gain = ctx.createGain()
              osc.connect(gain)
              gain.connect(ctx.destination)
              osc.frequency.value = freq
              gain.gain.value = 0.3
              osc.start(ctx.currentTime + startOffset)
              osc.stop(ctx.currentTime + startOffset + duration)
            }
            playBeep(880, 0, 0.3)
            playBeep(1100, 0.4, 0.2)
          } catch {}
        }
        prevAlertCount.current = newAlerts.length
        // Guard: never overwrite with an empty poll result (endpoint filter/auth drift would blank the tab)
        if (newAlerts.length > 0) setLiveAlerts(newAlerts)
      }
    }, 30000)
    return () => clearInterval(interval)
  }, [])
  const [formError, setFormError] = useState("")
  const router = useRouter()

  // staffing analysis - memoized so it only recomputes when jobs/team/assignments change
  const staffingResults = useMemo(() => analyzeAllJobs(
    jobs.map((j: any) => ({
      id: j.id,
      name: j.name,
      required_trades: Array.isArray(j.required_trades) ? j.required_trades : [],
    })),
    teamMembers.map((m: any) => ({
      id: m.id,
      name: m.name,
      role: m.role,
      is_active: m.is_active,
      trades: Array.isArray(m.trades) ? m.trades : [],
    })),
    localAssignments.map((a: any) => ({
      job_id: a.job_id,
      user_id: a.user_id,
    }))
  ), [jobs, teamMembers, localAssignments])

  // alerts: operational issues only (exclude "unspecified" - those are setup tasks, not ops)
  const staffingAlerts = useMemo(
    () => jobsNeedingAttention(staffingResults).filter((r: any) => r.status !== "unspecified"),
    [staffingResults]
  )

  // lookup map for per-row badges
  const staffingByJobId = useMemo(() => {
    const m: Record<string, any> = {}
    for (const r of staffingResults) m[r.jobId] = r
    return m
  }, [staffingResults])

  // Filtered/searched team members for the Team tab
  const filteredTeamMembers = useMemo(() => {
    const q = teamSearch.trim().toLowerCase()
    return teamMembers.filter((m: any) => {
      // Search: name + email
      if (q) {
        const name = (m.name || "").toLowerCase()
        const email = (m.email || "").toLowerCase()
        if (!name.includes(q) && !email.includes(q)) return false
      }
      // Role
      if (teamRoleFilter !== "all" && m.role !== teamRoleFilter) return false
      // Status
      if (teamStatusFilter === "active" && m.is_active === false) return false
      if (teamStatusFilter === "inactive" && m.is_active !== false) return false
      // Trade
      if (teamTradeFilter !== "all") {
        const trades = Array.isArray(m.trades) ? m.trades : []
        if (!trades.includes(teamTradeFilter)) return false
      }
      return true
    })
  }, [teamMembers, teamSearch, teamRoleFilter, teamTradeFilter, teamStatusFilter])

  // Counts per role/trade/status for the filter chips
  const teamCounts = useMemo(() => {
    const byRole: Record<string, number> = { all: teamMembers.length, installer: 0, foreman: 0, subcontractor: 0, admin: 0 }
    const byTrade: Record<string, number> = {}
    let active = 0, inactive = 0
    for (const m of teamMembers) {
      if (m.role && byRole[m.role] !== undefined) byRole[m.role]++
      if (m.is_active === false) inactive++
      else active++
      const trades = Array.isArray(m.trades) ? m.trades : []
      for (const t of trades) byTrade[t] = (byTrade[t] || 0) + 1
    }
    return { byRole, byTrade, active, inactive }
  }, [teamMembers])

  // ============================================================
  // Overview triage view: derived data
  // ============================================================
  const overviewData = useMemo(() => {
    // Measured from the shared clock, NOT from a fresh Date(). This memo runs
    // on the server and again in the browser, and "9h 31m late" computed a
    // second apart is a different string -- which threw the whole tree away on
    // every load (Sentry e4a10aa82ed64f15b4fb996e02e3a194, reported against
    // LateNote, whose minsLate comes from here).
    const now = new Date(nowMs)
    const startOfToday = new Date(now); startOfToday.setHours(0,0,0,0)
    const startOfWeek = new Date(now)
    const day = startOfWeek.getDay()
    startOfWeek.setDate(startOfWeek.getDate() - (day === 0 ? 6 : day - 1))
    startOfWeek.setHours(0,0,0,0)
    const startOfLastWeek = new Date(startOfWeek); startOfLastWeek.setDate(startOfLastWeek.getDate() - 7)

    // Resolved alert ids set for fast lookup
    const resolvedIds = new Set((resolvedAlerts || []).map((r: any) => r.alert_id || r.id))

    // ZONE 1: Action queue
    const unreadBlockerAlerts = (alerts || []).filter((a: any) => a.alert_type === "blocker" && !resolvedIds.has(a.id))
    const understaffedJobs = staffingAlerts // already filtered to non-unspecified ops issues
    const unspecifiedJobs = staffingResults.filter((r: any) => r.status === "unspecified")
    const oldestPendingQA = (pendingQA || []).reduce((oldest: any, q: any) => {
      if (!oldest) return q
      return new Date(q.created_at) < new Date(oldest.created_at) ? q : oldest
    }, null)
    const oldestQAAgeHours = oldestPendingQA
      ? Math.floor((now.getTime() - new Date(oldestPendingQA.created_at).getTime()) / (1000 * 60 * 60))
      : 0

    // The thirty day grace before a newly chosen retention policy first
    // deletes anything. Computed from the company row, which the page already
    // has, so this costs no extra query.
    const retention = retentionState(
      company?.data_retention_days,
      company?.retention_policy_set_at,
      now,
    )
    const retentionWarning =
      retention.warn && retention.firstPurgeAt
        ? `Anything older than ${retentionLabel(retention.retentionDays)} goes on ` +
          `${retention.firstPurgeAt.toLocaleDateString("en-GB", { day: "numeric", month: "long" })}` +
          (retention.daysUntilFirstPurge !== null ? ` — ${retention.daysUntilFirstPurge} days` : "")
        : null

    const injuries = openIncidents.filter((i: any) => i.kind === "injury")

    // Retention, split by whether the date has arrived. The states come from
    // the server, which computed them with lib/retention.ts -- this does not
    // re-derive them from dates, because two implementations of "is this due"
    // is exactly how the board ends up disagreeing with the Retention tab.
    const retentionClaimable = retentionJobs.filter((j: any) => j.state === "claimable")
    const retentionDueSoon = retentionJobs.filter((j: any) => j.state === "due_soon")

    // The sub-line carries the worst case, not a total. "4 claims due" with
    // nothing beside it reads as a queue; "oldest 214 days overdue" is the part
    // that makes somebody open the tab.
    const mostOverdueDays = retentionClaimable.reduce(
      (worst: number, j: any) => Math.min(worst, j.daysUntilClaim ?? 0),
      0,
    )
    const retentionOverdueSub =
      mostOverdueDays < 0
        ? `Oldest ${Math.abs(mostOverdueDays)} ${Math.abs(mostOverdueDays) === 1 ? "day" : "days"} overdue`
        : "Due today"

    const soonestDays = retentionDueSoon.reduce(
      (soonest: number, j: any) => Math.min(soonest, j.daysUntilClaim ?? Infinity),
      Infinity,
    )
    const retentionSoonSub = Number.isFinite(soonestDays)
      ? `Next in ${soonestDays} ${soonestDays === 1 ? "day" : "days"}`
      : ""

    const actionItems = [
      // First in the list, always. An open injury outranks every other thing
      // an admin could be looking at, and a hazard nobody has closed is a live
      // problem rather than a queue item.
      injuries.length > 0 && {
        key: "injuries",
        label: injuries.length === 1 ? "Injury reported" : `${injuries.length} injuries reported`,
        sub: "Not closed",
        tab: "incidents",
        severity: "high",
      },
      openIncidents.length - injuries.length > 0 && {
        key: "incidents",
        label:
          openIncidents.length - injuries.length === 1
            ? "Open incident"
            : `${openIncidents.length - injuries.length} open incidents`,
        sub: "Near miss or hazard, not closed",
        tab: "incidents",
        severity: "high",
      },
      pendingQA.length > 0 && {
        key: "qa",
        label: pendingQA.length === 1 ? "QA approval waiting" : `${pendingQA.length} QA approvals waiting`,
        sub: oldestQAAgeHours > 24 ? `Oldest ${Math.floor(oldestQAAgeHours/24)}d` : `Oldest ${oldestQAAgeHours}h`,
        tab: "approvals",
        severity: oldestQAAgeHours > 48 ? "high" : "medium",
      },
      unreadBlockerAlerts.length > 0 && {
        key: "blockers",
        label: unreadBlockerAlerts.length === 1 ? "Unread blocker alert" : `${unreadBlockerAlerts.length} unread blocker alerts`,
        sub: "",
        tab: "alerts",
        severity: "high",
      },
      // Money a client is holding that is now askable for. Below the safety
      // items and the QA queue, which are about today; above the setup tasks,
      // because a retention claim has a date on it and the others do not.
      //
      // Claimable is high and overdue says so in the sub-line. A claim that
      // went past its date is not a reminder any more, it is money sitting
      // with someone else, and the count of days is the part that makes anyone
      // act on it.
      retentionClaimable.length > 0 && {
        key: "retention-claimable",
        label:
          retentionClaimable.length === 1
            ? "Retention claim due"
            : `${retentionClaimable.length} retention claims due`,
        sub: retentionOverdueSub,
        tab: "retention",
        severity: "high",
      },
      retentionDueSoon.length > 0 && {
        key: "retention-soon",
        label:
          retentionDueSoon.length === 1
            ? "Retention claim due soon"
            : `${retentionDueSoon.length} retention claims due soon`,
        sub: retentionSoonSub,
        tab: "retention",
        severity: "medium",
      },
      // Records are about to start being deleted. Above the setup tasks because
      // it has a date on it, and it is the only item here whose deadline
      // destroys something.
      retentionWarning && {
        key: "retention",
        label: "Records will start being deleted",
        sub: retentionWarning,
        tab: "settings",
        severity: "high",
      },
      understaffedJobs.length > 0 && {
        key: "staffing",
        label: understaffedJobs.length === 1 ? "Job needs staffing" : `${understaffedJobs.length} jobs need staffing`,
        sub: "",
        tab: "jobs",
        severity: "medium",
      },
      // The two steps that used to lock the setup wizard. They are real work
      // and they matter later; they are not a reason to stand between somebody
      // and their first job, so they live here as setup tasks instead.
      jobAssignments.length === 0 && jobs.some((j: any) => j.status === "active") &&
        teamMembers.some((m: any) => isFieldOrSupervisor(m.role) && m.is_active !== false) && {
        key: "assignments",
        label: "Nobody is assigned to a job yet",
        sub: "A worker with no assignment sees an empty app",
        tab: "jobs",
        severity: "medium",
      },
      schedulesCount === 0 && teamMembers.some((m: any) => isFieldOrSupervisor(m.role) && m.is_active !== false) && {
        key: "hours",
        label: "No working hours set",
        sub: "Setup task — needed for lateness and payroll, not for capture",
        tab: "schedule",
        severity: "low",
      },
      unspecifiedJobs.length > 0 && {
        key: "trades",
        label: unspecifiedJobs.length === 1 ? "Job has no trades set" : `${unspecifiedJobs.length} jobs have no trades set`,
        sub: "Setup task",
        tab: "jobs",
        severity: "low",
      },
    ].filter(Boolean) as any[]

    // ZONE 2: Live state
    const todaySignins = (signins || []).filter((s: any) => new Date(s.signed_in_at) >= startOfToday)
    const onSiteByJobId: Record<string, number> = {}
    for (const s of todaySignins) {
      if (!s.signed_out_at) {
        onSiteByJobId[s.job_id] = (onSiteByJobId[s.job_id] || 0) + 1
      }
    }
    const activeJobs = jobs.filter((j: any) => j.status === "active")
    const onSiteTiles = activeJobs.map((j: any) => {
      const onSiteCount = onSiteByJobId[j.id] || 0
      const assignedCount = localAssignments.filter((a: any) => a.job_id === j.id).length
      return { jobId: j.id, jobName: j.name, onSiteCount, assignedCount }
    })

    // Today's hours signed (only completed signins)
    let todayHours = 0
    for (const s of todaySignins) {
      if (s.signed_in_at && s.signed_out_at) {
        const ms = new Date(s.signed_out_at).getTime() - new Date(s.signed_in_at).getTime()
        if (ms > 0) todayHours += ms / (1000 * 60 * 60)
      }
    }

    // Attendance gaps: assigned to an active job but no current sign-in today
    const signedInUserIds = new Set((signins || []).filter((s: any) => !s.signed_out_at).map((s: any) => s.user_id))
    const attendanceGaps: Array<{ installerName: string; jobName: string }> = []
    for (const job of activeJobs) {
      const assigned = localAssignments.filter((a: any) => a.job_id === job.id)
      for (const a of assigned) {
        if (!signedInUserIds.has(a.user_id)) {
          const member = (teamMembers || []).find((m: any) => m.id === a.user_id)
          if (member) attendanceGaps.push({ installerName: member.name, jobName: job.name })
        }
      }
    }

    // Live hours: today's signed-out hours plus elapsed time on active shifts
    let liveHours = todayHours
    for (const s of todaySignins) {
      if (s.signed_in_at && !s.signed_out_at) {
        const ms = now.getTime() - new Date(s.signed_in_at).getTime()
        if (ms > 0) liveHours += ms / (1000 * 60 * 60)
      }
    }

    // Recent activity: last 8 sign in/out events, newest first
    const allEvents: Array<{ name: string; jobName: string; time: Date; type: "in" | "out" }> = []
    for (const s of (signins || [])) {
      const member = (teamMembers || []).find((m: any) => m.id === s.user_id)
      const job = jobs.find((j: any) => j.id === s.job_id)
      const name = s.users?.name ?? member?.name ?? "?"
      const jobName = job?.name || "Unknown job"
      if (s.signed_in_at) allEvents.push({ name, jobName, time: new Date(s.signed_in_at), type: "in" })
      if (s.signed_out_at) allEvents.push({ name, jobName, time: new Date(s.signed_out_at), type: "out" })
    }
    allEvents.sort((a, b) => b.time.getTime() - a.time.getTime())
    const recentActivity = allEvents.slice(0, 8)

    // Last 7 days sparkline (hours per day, oldest -> newest)
    const sparkline: number[] = []
    for (let i = 6; i >= 0; i--) {
      const dayStart = new Date(startOfToday); dayStart.setDate(dayStart.getDate() - i)
      const dayEnd = new Date(dayStart); dayEnd.setDate(dayEnd.getDate() + 1)
      let dayHours = 0
      for (const s of (signins || [])) {
        if (!s.signed_in_at || !s.signed_out_at) continue
        const t = new Date(s.signed_in_at)
        if (t >= dayStart && t < dayEnd) {
          const ms = new Date(s.signed_out_at).getTime() - t.getTime()
          if (ms > 0) dayHours += ms / (1000 * 60 * 60)
        }
      }
      sparkline.push(Math.round(dayHours))
    }

    // ZONE 3: Trajectory (this week vs last week)
    function hoursInRange(start: Date, end: Date): number {
      let h = 0
      for (const s of (signins || [])) {
        if (!s.signed_in_at || !s.signed_out_at) continue
        const t = new Date(s.signed_in_at)
        if (t >= start && t < end) {
          const ms = new Date(s.signed_out_at).getTime() - t.getTime()
          if (ms > 0) h += ms / (1000 * 60 * 60)
        }
      }
      return Math.round(h)
    }
    const hoursThisWeek = hoursInRange(startOfWeek, now)
    const hoursLastWeek = hoursInRange(startOfLastWeek, startOfWeek)

    // Jobs completed this week vs last week (uses updated_at if present, falls back to created_at)
    function jobsCompletedInRange(start: Date, end: Date): number {
      return jobs.filter((j: any) => {
        if (j.status !== "completed") return false
        const ts = j.updated_at || j.created_at
        if (!ts) return false
        const t = new Date(ts)
        return t >= start && t < end
      }).length
    }
    const jobsCompletedThisWeek = jobsCompletedInRange(startOfWeek, now)
    const jobsCompletedLastWeek = jobsCompletedInRange(startOfLastWeek, startOfWeek)

    // Installer hours this week
    const installerHoursThisWeek: Record<string, number> = {}
    for (const s of (signins || [])) {
      if (!s.signed_in_at || !s.signed_out_at) continue
      const t = new Date(s.signed_in_at)
      if (t >= startOfWeek && t < now) {
        const ms = new Date(s.signed_out_at).getTime() - t.getTime()
        if (ms > 0) installerHoursThisWeek[s.user_id] = (installerHoursThisWeek[s.user_id] || 0) + ms / (1000 * 60 * 60)
      }
    }

    // Job RAG status
    const jobRAG = activeJobs.map((j: any) => {
      const assigned = localAssignments.filter((a: any) => a.job_id === j.id)
      const onSite = onSiteByJobId[j.id] || 0
      const jobSignins = (signins || []).filter((s: any) => s.job_id === j.id)
      const lastSignin = jobSignins.length > 0 ? new Date(Math.max(...jobSignins.map((s: any) => new Date(s.signed_in_at).getTime()))) : null
      const daysSinceActivity = lastSignin ? (now.getTime() - lastSignin.getTime()) / (1000 * 60 * 60 * 24) : 999
      const jobAlerts = (alerts || []).filter((a: any) => a.job_id === j.id && a.alert_type === 'blocker' && !resolvedIds.has(a.id))
      const jobPendingQA = (pendingQA || []).filter((q: any) => q.job_id === j.id)
      let rag: 'green' | 'amber' | 'red' = 'green'
      if (jobAlerts.length > 0 || daysSinceActivity > 3) rag = 'red'
      else if (assigned.length > 0 && onSite === 0) rag = 'amber'
      else if (jobPendingQA.length > 0) rag = 'amber'
      return { jobId: j.id, jobName: j.name, rag, onSite, assigned: assigned.length, openBlockers: jobAlerts.length, pendingQA: jobPendingQA.length, daysSinceActivity: Math.floor(daysSinceActivity) }
    }).sort((a: any, b: any) => { const order: any = { red: 0, amber: 1, green: 2 }; return order[a.rag] - order[b.rag] })

    // Attendance with minutes late.
    // expectedStart and userId are carried through for presentation only: the
    // "not signed in yet" table shows the shift time each person was due, and
    // must never flag the viewer's own account as late.
    const attendanceWithTime: Array<{ userId: string; installerName: string; initials: string; jobTitle: string; jobName: string; expectedStart: string; minsLate: number }> = []
    for (const job of activeJobs) {
      const assigned = localAssignments.filter((a: any) => a.job_id === job.id)
      const shiftStart = job.start_time || '08:00'
      const [sh, sm] = shiftStart.split(':').map(Number)
      const expectedStart = new Date(startOfToday); expectedStart.setHours(sh, sm, 0, 0)
      const minsLate = Math.max(0, Math.floor((now.getTime() - expectedStart.getTime()) / 60000))
      for (const a of assigned) {
        if (!signedInUserIds.has(a.user_id)) {
          const member = (teamMembers || []).find((m: any) => m.id === a.user_id)
          if (member) attendanceWithTime.push({
            userId: member.id,
            installerName: member.name,
            initials: member.initials || String(member.name || "?").split(" ").map((p: string) => p[0] || "").join("").toUpperCase().slice(0, 2),
            jobTitle: member.role || "",
            jobName: job.name,
            expectedStart: shiftStart,
            minsLate,
          })
        }
      }
    }

    const unresolvedAlertCount = (alerts || []).filter((a: any) => !resolvedIds.has(a.id)).length
    const oldAlertCount = (alerts || []).filter((a: any) => !resolvedIds.has(a.id) && (now.getTime() - new Date(a.created_at).getTime()) > 7 * 86400000).length

    // On site now: per-person active signins (command-centre cards)
    const onSiteNow = todaySignins.filter((s: any) => !s.signed_out_at).map((s: any) => {
      const member = (teamMembers || []).find((m: any) => m.id === s.user_id)
      const job = jobs.find((j: any) => j.id === s.job_id)
      const name = s.users?.name ?? member?.name ?? "?"
      const initials = s.users?.initials || member?.initials || name.split(" ").map((p: string) => p[0] || "").join("").toUpperCase().slice(0, 2)
      return { name, initials, jobName: job?.name || "Unknown job", signedInAt: s.signed_in_at }
    })

    // Sparkline day labels (Mon/Tue...) aligned with the 7-day sparkline
    const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
    const sparklineLabels: string[] = []
    for (let i = 6; i >= 0; i--) {
      const d = new Date(startOfToday); d.setDate(d.getDate() - i)
      sparklineLabels.push(dayNames[d.getDay()])
    }

    return {
      actionItems,
      onSiteTiles,
      onSiteNow,
      todayHours: Math.round(todayHours),
      liveHours: Math.round(liveHours),
      attendanceGaps,
      attendanceWithTime,
      recentActivity,
      sparkline,
      sparklineLabels,
      hoursThisWeek,
      hoursLastWeek,
      jobsCompletedThisWeek,
      jobsCompletedLastWeek,
      installerHoursThisWeek,
      jobRAG,
      unresolvedAlertCount,
      oldAlertCount,
    }
  }, [nowMs, jobs, signins, alerts, resolvedAlerts, pendingQA, localAssignments, staffingAlerts, staffingResults, teamMembers, openIncidents, retentionJobs])

  const supabase = createClient()

  useEffect(() => {
    const key = process.env.NEXT_PUBLIC_GOOGLE_MAPS_KEY
    if (!key) return
    function init() {
      if (!(window as any).google) return
      if (addAddressRef.current) {
        const ac = new (window as any).google.maps.places.Autocomplete(addAddressRef.current, { types: ["address"] })
        ac.addListener("place_changed", () => {
          const place = ac.getPlace()
          if (place.formatted_address) setJobAddress(place.formatted_address)
          if (place.geometry?.location) { setJobLat(place.geometry.location.lat()); setJobLng(place.geometry.location.lng()) }
          setJobPlaceSelected(true)
        })
      }
      if (editAddressRef.current) {
        const ac2 = new (window as any).google.maps.places.Autocomplete(editAddressRef.current, { types: ["address"] })
        ac2.addListener("place_changed", () => {
          const place = ac2.getPlace()
          if (place.formatted_address) setEditJobAddress(place.formatted_address)
          if (place.geometry?.location) { setEditJobLat(place.geometry.location.lat()); setEditJobLng(place.geometry.location.lng()) }
          setEditJobPlaceSelected(true)
        })
      }
    }
    if ((window as any).google) { init(); return }
    if (!document.getElementById("gmaps")) {
      const s = document.createElement("script")
      s.id = "gmaps"
      s.src = "https://maps.googleapis.com/maps/api/js?key=" + key + "&libraries=places"
      s.async = true
      s.onload = init
      document.head.appendChild(s)
    }
  }, [])

  useEffect(() => {
    if (!showAddJob) return
    const interval = setInterval(() => {
      if (!(window as any).google || !addAddressRef.current) return
      clearInterval(interval)
      const ac = new (window as any).google.maps.places.Autocomplete(addAddressRef.current, { types: ["address"] })
      ac.addListener("place_changed", () => {
        const place = ac.getPlace()
        if (place.formatted_address) setJobAddress(place.formatted_address)
        if (place.geometry?.location) { setJobLat(place.geometry.location.lat()); setJobLng(place.geometry.location.lng()) }
        setJobPlaceSelected(true)
      })
    }, 100)
    return () => clearInterval(interval)
  }, [showAddJob])

  useEffect(() => {
    if (!editingJobId) return
    const interval = setInterval(() => {
      if (!(window as any).google || !editAddressRef.current) return
      clearInterval(interval)
      const ac = new (window as any).google.maps.places.Autocomplete(editAddressRef.current, { types: ["address"] })
      ac.addListener("place_changed", () => {
        const place = ac.getPlace()
        if (place.formatted_address) setEditJobAddress(place.formatted_address)
        if (place.geometry?.location) { setEditJobLat(place.geometry.location.lat()); setEditJobLng(place.geometry.location.lng()) }
        setEditJobPlaceSelected(true)
      })
    }, 100)
    return () => clearInterval(interval)
  }, [editingJobId])

  // Keep the latest edit lat/lng available to the map-creation effect without
  // re-running it on every drag.
  editLatLngRef.current = { lat: editJobLat, lng: editJobLng }

  // Draggable map preview in the edit form. (Re)creates the map when an edit
  // form opens with a pin, or when a pin first appears (e.g. address picked).
  useEffect(() => {
    editMapObj.current = null
    editMarkerObj.current = null
    if (!editingJobId) return
    let iv: any
    const init = () => {
      const google = (window as any).google
      if (!google || !editMapRef.current) return false
      const { lat, lng } = editLatLngRef.current
      if (lat == null || lng == null) return false
      const pos = { lat: Number(lat), lng: Number(lng) }
      editMapObj.current = new google.maps.Map(editMapRef.current, {
        center: pos, zoom: 16, mapTypeControl: false, streetViewControl: false, fullscreenControl: false,
      })
      editMarkerObj.current = new google.maps.Marker({ position: pos, map: editMapObj.current, draggable: true })
      editMarkerObj.current.addListener("dragend", (e: any) => {
        setEditJobLat(e.latLng.lat()); setEditJobLng(e.latLng.lng()); setEditJobPlaceSelected(true)
      })
      return true
    }
    if (!init()) { iv = setInterval(() => { if (init()) clearInterval(iv) }, 200) }
    return () => { if (iv) clearInterval(iv) }
  }, [editingJobId, editJobLat != null && editJobLng != null])

  // Keep the marker/centre in sync when lat/lng changes (autocomplete or drag).
  useEffect(() => {
    if (!editMapObj.current || !editMarkerObj.current) return
    if (editJobLat == null || editJobLng == null) return
    const pos = { lat: Number(editJobLat), lng: Number(editJobLng) }
    editMarkerObj.current.setPosition(pos)
    editMapObj.current.panTo(pos)
  }, [editJobLat, editJobLng])

  function switchTab(tab: string) {
    if (!isTabVisible(tab, vertical)) return
    setActiveTab(tab)
    try { localStorage.setItem("vantro_tab", tab) } catch {}
  }

  async function handleSignOut() { await supabase.auth.signOut(); router.push("/login") }
  async function approveQA(id: string) { await supabase.from("qa_submissions").update({ state: "approved", reviewed_at: new Date().toISOString() }).eq("id", id); router.refresh() }
  async function rejectQA(id: string, note: string) { await supabase.from("qa_submissions").update({ state: "rejected", rejection_note: note, reviewed_at: new Date().toISOString() }).eq("id", id); router.refresh() }
  async function resolveAlert(id: string) {
    if (!resolutionNote.trim()) { alert("Please enter a resolution note"); return }
    setSaving(true)
    await fetch("/api/alerts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ alertId: id, resolutionNote }) })
    setResolvingAlert(null)
    setResolutionNote("")
    setSaving(false)
    window.location.reload()
  }

  async function sendClientInvite(jobId: string) {
    if (!inviteName.trim() || !inviteEmail.trim()) { alert("Enter name and email"); return }
    setInviteSending(true)
    const res = await fetch("/api/client/invite", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: inviteName, email: inviteEmail, jobId }) })
    const data = await res.json()
    setInviteSending(false)
    if (data.success) { setInvitingJobId(null); setInviteName(""); setInviteEmail(""); setToast({ message: "Client invite sent!", type: "success" }) }
    else { alert(data.error || "Failed to send invite") }
  }

  async function replyToDiary(entryId: string, userId: string) {
    if (!diaryReply.trim()) { alert("Please enter a reply"); return }
    setReplySending(true)
    try {
      const res = await fetch("/api/diary/reply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ entryId, userId, message: diaryReply })
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        alert("Could not send reply: " + (err.error || "Unknown error"))
        setReplySending(false)
        return
      }
      setLocalReplies(prev => ({ ...prev, [entryId]: diaryReply.trim() }))
      setReplyingDiary(null)
      setDiaryReply("")
    } catch (e: any) {
      alert("Network error sending reply: " + (e?.message || ""))
    } finally {
      setReplySending(false)
    }
  }

  async function markAlertRead(id: string) { await supabase.from("alerts").update({ is_read: true }).eq("id", id); router.refresh() }

  async function addJob() {
    if (!jobName.trim()) { setFormError("Enter a job name"); return }
    // NO ADDRESS REQUIRED. The job form used to refuse to save without a
    // Places-verified address or a distance-from-site, which is a geography
    // exam standing between somebody and their first job. The server has never
    // needed it: a job with no coordinates is anchored by the FIRST sign-in,
    // from the worker's own GPS (app/api/signin/route.ts), and the geofence is
    // skipped for that one shift. So an address is worth asking for and not
    // worth refusing over.
    // NO ADDRESS REQUIRED. This used to refuse to save without a
    // Places-verified address or a distance-from-site: a geography exam
    // between somebody and their first job. The server never needed it -- a
    // job with no coordinates is anchored by the FIRST sign-in, from the
    // worker's own GPS (app/api/signin/route.ts), and the geofence is skipped
    // for that one shift. Worth asking for, not worth refusing over.
    setSaving(true); setFormError("")
    const createRes = await fetch("/api/admin/jobs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: jobName.trim(), address: jobAddress.trim(), status: "active", checklist_template_id: jobTemplateId || null, lat: jobLat, lng: jobLng, gps_source: (jobLat != null && jobLng != null) ? "manual" : null, start_time: jobStartTime, sign_out_time: jobSignOutTime, distance_from_site_km: jobDistanceKm.trim() === "" ? null : Number(jobDistanceKm), contractor: jobContractor.trim() || null, geofence_radius_metres: jobGeofenceRadius.trim() === "" ? null : Number(jobGeofenceRadius), required_trades: multiTradeEnabled ? jobRequiredTrades : null }) })
    const createData = await createRes.json().catch(() => ({}))
    if (!createRes.ok) { setFormError([createData.error, createData.hint, createData.details].filter(Boolean).join(" · ") || "Could not create job"); setSaving(false); return }
    const newJobData = createData.id ? { id: createData.id } : null
    if (jobTemplateIds.length > 0 && newJobData) { for (const tid of jobTemplateIds) { await fetch("/api/checklist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "assign_to_job", jobId: newJobData.id, templateId: tid }) }) } }
    if (jobAssignedMembers.length > 0) { const newJob = await supabase.from("jobs").select("id").eq("company_id", userData.company_id).order("created_at", { ascending: false }).limit(1).single(); if (newJob.data) { for (const uid of jobAssignedMembers) { await supabase.from("job_assignments").upsert({ job_id: newJob.data.id, user_id: uid, company_id: userData.company_id }, { onConflict: "job_id,user_id" }) } } }
    setJobName(""); setJobAddress(""); setJobDistanceKm(""); setJobContractor(""); setJobGeofenceRadius(""); setJobTemplateId(""); setJobTemplateIds([]); setJobAssignedMembers([]); setJobPlaceSelected(false); setShowAddJob(false); setSaving(false); setJobStartTime(companyDefaultStart); setJobSignOutTime(companyDefaultSignOut); setJobRequiredTrades([])
    router.refresh()
  }

  async function updateJob(jobId: string) {
    if (!editJobName.trim()) { setFormError("Enter a job name"); return }
    if (!editJobPlaceSelected && (editJobLat == null || editJobLng == null) && !editJobDistanceKm.trim()) { setFormError("Address must be verified - please pick from the Google Maps dropdown, or enter a distance from site for remote locations"); return }
    setSaving(true); setFormError("")
    const newStatus = editJobStatus || "active"
    const updateRes = await fetch("/api/admin/jobs", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jobId, name: editJobName.trim(), address: editJobAddress.trim(), lat: editJobLat, lng: editJobLng, ...(editJobPlaceSelected ? { gps_source: "manual" } : {}), status: newStatus, start_time: editJobStartTime, sign_out_time: editJobSignOutTime, distance_from_site_km: editJobDistanceKm.trim() === "" ? null : Number(editJobDistanceKm), contractor: editJobContractor.trim() || null, geofence_radius_metres: editJobGeofenceRadius.trim() === "" ? null : Number(editJobGeofenceRadius), required_trades: multiTradeEnabled ? (editJobRequiredTrades || []) : [] }) })
    const updateData = await updateRes.json().catch(() => ({}))
    if (newStatus === "completed" || newStatus === "cancelled") {
      // Through a server route, not the browser client. This single line was
      // the reason RLS on signins had to let any authenticated company member
      // UPDATE evidence, which let an admin or foreman edit any attendance row
      // through PostgREST. See app/api/admin/jobs/sign-out-all/route.ts.
      await fetch("/api/admin/jobs/sign-out-all", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId }),
      })
    }
    if (!updateRes.ok) { setFormError([updateData.error, updateData.hint, updateData.details].filter(Boolean).join(" · ") || "Could not update job"); setSaving(false); return }
    const { error: delErr } = await supabase.from("job_checklists").delete().eq("job_id", jobId)
    if (delErr) { setFormError("Couldn't update checklists: " + delErr.message); setSaving(false); return }
    if (editJobTemplateIds.length > 0) {
      const { error: insErr } = await supabase.from("job_checklists").insert(editJobTemplateIds.map((tid: string) => ({ job_id: jobId, template_id: tid })))
      if (insErr) { setFormError("Couldn't save checklists: " + insErr.message); setSaving(false); return }
    }
    // Sync team assignments to match the edit-form checkboxes.
    await supabase.from("job_assignments").delete().eq("job_id", jobId)
    if (editJobAssignedMembers.length > 0) {
      await supabase.from("job_assignments").insert(editJobAssignedMembers.map((uid: string) => ({ job_id: jobId, user_id: uid, company_id: userData.company_id })))
    }
    setEditingJobId(null); setSaving(false); setEditJobRequiredTrades([]); setEditJobAssignedMembers([])
    window.location.reload()
  }

  async function archiveJob(jobId: string, jobName: string) {
    if (!window.confirm("Archive job: " + jobName + "? It will be hidden from the jobs list but all data is retained for audit purposes.")) return
    const res = await fetch("/api/jobs/archive", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jobId }) })
    if (res.ok) { window.location.href = "/admin?tab=jobs" }
    else { const d = await res.json(); alert("Failed to archive: " + d.error) }
  }

  // csv_import_v1
  // csv_parser_fix_v1
  function parseCsvText(text: string): Array<{name:string; email:string; role:string}> {
    const CR = String.fromCharCode(13)
    const LF = String.fromCharCode(10)
    const cleaned = text.split(CR).join("")
    const lines = cleaned.split(LF).map((l) => l.trim()).filter((l) => l.length > 0)
    if (lines.length === 0) return []
    let startIdx = 0
    const first = lines[0].toLowerCase()
    if (first.indexOf("name") !== -1 && first.indexOf("email") !== -1) {
      startIdx = 1
    }
    const rows: Array<{name:string; email:string; role:string}> = []
    for (let i = startIdx; i < lines.length; i++) {
      const cols = lines[i].split(",").map((c) => c.trim().replace(/^"|"$/g, ""))
      if (cols.length < 2) continue
      const name = cols[0] || ""
      const email = cols[1] || ""
      const role = cols[2] || "installer"
      rows.push({ name, email, role })
    }
    return rows
  }
  async function handleCsvFile(file: File) {
    setCsvError("")
    setCsvResults(null)
    if (!file.name.toLowerCase().endsWith(".csv") && file.type !== "text/csv") {
      setCsvError("Please choose a .csv file")
      return
    }
    try {
      const text = await file.text()
      const rows = parseCsvText(text)
      if (rows.length === 0) {
        setCsvError("No rows found in file")
        return
      }
      if (rows.length > 200) {
        setCsvError("Max 200 rows per import. Split your file.")
        return
      }
      setCsvRows(rows)
    } catch (err: any) {
      setCsvError(err?.message || "Could not read file")
    }
  }
  async function bulkImport() {
    if (csvRows.length === 0) return
    setCsvImporting(true)
    setCsvResults(null)
    try {
      const res = await fetch("/api/admin/team/bulk-import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rows: csvRows }),
      })
      const data = await res.json()
      if (!res.ok) {
        setCsvError(data.error || "Import failed")
        setCsvResults(data.results ? data : null)
        setCsvImporting(false)
        return
      }
      setCsvResults(data)
      // Send invites for created rows
      const created = (data.results || []).filter((r: any) => r.status === "created")
      for (const c of created) {
        try {
          await fetch("/api/invite", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email: c.email, name: c.name, role: csvRows.find(r => r.email.toLowerCase() === c.email)?.role || "installer" }),
          })
        } catch {}
      }
      router.refresh()
    } catch (err: any) {
      setCsvError(err?.message || "Import failed")
    }
    setCsvImporting(false)
  }
  function downloadSampleCsv() {
    const NL = String.fromCharCode(10)
    const sample =
      "name,email,role" + NL +
      "Pete Walker,pete@example.com,installer" + NL +
      "Tom Burke,tom@example.com,foreman" + NL
    const blob = new Blob([sample], { type: "text/csv" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = "vantro-team-template.csv"
    a.click()
    URL.revokeObjectURL(url)
  }
  function resetCsvImport() {
    setShowCsvImport(false)
    setCsvRows([])
    setCsvError("")
    setCsvResults(null)
  }

  // billing_polish_v1
  async function handleOpenBillingPortal() {
    try {
      const res = await fetch("/api/billing/portal", { method: "POST" })
      const data = await res.json()
      if (data?.url) {
        window.open(data.url, "_blank", "noopener,noreferrer")
        return
      }
      alert(data?.error || "Could not open billing portal. Please try again or contact support.")
    } catch (err) {
      alert("Could not open billing portal. Please try again or contact support.")
    }
  }

  async function addMember() {
    if (!memberName.trim() || !memberEmail.trim()) { setFormError("Enter name and email"); return }
    setSaving(true); setFormError("")
    // installer_limit_enforced_v1
    try {
      const { data: companyRow } = await supabase
        .from("companies")
        .select("installer_limit")
        .eq("id", userData.company_id)
        .single()
      const limit = companyRow?.installer_limit
      if (limit) {
        const { count: activeCount } = await supabase
          .from("users")
          .select("*", { count: "exact", head: true })
          .eq("company_id", userData.company_id)
          .in("role", FIELD_FOREMAN_SUBBIE)
          .eq("is_active", true)
        if (activeCount !== null && activeCount >= limit) {
          setFormError(`You've reached your plan limit of ${limit} installers. Upgrade your plan to add more, or remove an existing user first.`)
          setSaving(false)
          return
        }
      }
    } catch {}
    const initials = memberName.trim().split(" ").map((n: any) => n[0]).join("").toUpperCase().slice(0, 2)
    const { error } = await supabase.from("users").insert({ company_id: userData.company_id, name: memberName.trim(), email: memberEmail.trim(), initials, role: memberRole, is_active: true, trades: multiTradeEnabled ? memberTrades : null })
    if (error) { setFormError(error.message); setSaving(false); return }
    try {
      const res = await fetch("/api/invite", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: memberEmail.trim(), name: memberName.trim(), role: memberRole }) })
      const data = await res.json()
      if (!res.ok) {
        const msg = data.error || ""
        if (msg.includes("duplicate") || msg.includes("unique")) {
          setFormError("That email address is already on your team.")
        } else {
          setFormError(msg || "Something went wrong. Please try again.")
        }
        setSaving(false)
        return
      }
    } catch(e) { setFormError("Something went wrong. Please try again."); setSaving(false); return }
    setMemberName(""); setMemberEmail(""); setMemberRole("installer"); setShowAddMember(false); setSaving(false); setMemberTrades([])
    router.refresh()
  }

  async function removeMember(userId: string, authUserId: string, memberName?: string) {
    if (!window.confirm(`Delete ${memberName || "this member"} from your team? This permanently removes their account and cannot be undone.`)) return
    const res = await fetch("/api/team/remove", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ authUserId, userId }) })
    if (res.ok) { window.location.reload() }
    else { const d = await res.json().catch(() => ({})); alert(d.error || "Could not remove this member.") }
  }

  async function resendInvite(email: string, name: string) {
    const res = await fetch("/api/invite", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, name }) })
    if (res.ok) { alert("Invite sent to " + email) }
    else { const d = await res.json(); alert("Failed: " + d.error) }
  }

  async function resetPin(userId: string) {
    if (!window.confirm("Reset this installer PIN? They will need to set a new one.")) return
    await supabase.from("users").update({ pin_hash: null }).eq("id", userId)
    alert("PIN reset. They will need to set a new PIN on next login.")
  }

  async function toggleActive(userId: string, current: boolean) {
    await supabase.from("users").update({ is_active: !current }).eq("id", userId)
    router.refresh()
  }

  async function toggleAssignment(jobId: string, userId: string) {
    // optimistic-assign-2026-05-20 - update UI immediately, then sync DB, then refresh from server
    const existing = localAssignments.find((a: any) => a.job_id === jobId && a.user_id === userId)
    if (existing) {
      setLocalAssignments((prev: any[]) => prev.filter((a: any) => a.id !== existing.id))
      const { error } = await supabase.from("job_assignments").delete().eq("id", existing.id)
      if (error) {
        setLocalAssignments((prev: any[]) => [...prev, existing])
        console.error("[toggleAssignment] delete failed:", error.message)
        return
      }
    } else {
      const tempId = `temp-${Date.now()}`
      const optimisticRow = { id: tempId, job_id: jobId, user_id: userId, company_id: userData.company_id }
      setLocalAssignments((prev: any[]) => [...prev, optimisticRow])
      const { data, error } = await supabase.from("job_assignments").insert({ job_id: jobId, user_id: userId, company_id: userData.company_id }).select().single()
      if (error) {
        setLocalAssignments((prev: any[]) => prev.filter((a: any) => a.id !== tempId))
        console.error("[toggleAssignment] insert failed:", error.message)
        return
      }
      if (data) {
        setLocalAssignments((prev: any[]) => prev.map((a: any) => a.id === tempId ? data : a))
      }
    }
    router.refresh()
  }

  async function importChecklistPdf(file: File) {
    if (!file) return
    setImportingPdf(true)
    try {
      const fd = new FormData(); fd.append("file", file)
      const res = await fetch("/api/admin/checklist-templates/import-pdf", { method: "POST", body: fd })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setToast({ message: [data.error, data.detail].filter(Boolean).join(" · ") || "PDF import failed", type: "error" })
        setImportingPdf(false); return
      }
      const extra = [data.holdPoints ? `${data.holdPoints} hold point${data.holdPoints === 1 ? "" : "s"}` : "", data.photoItems ? `${data.photoItems} photo` : ""].filter(Boolean).join(", ")
      setToast({ message: `Imported "${data.template?.name}" — ${data.itemCount} items${extra ? " (" + extra + ")" : ""}`, type: "success" })
      setImportingPdf(false)
      router.refresh()
    } catch {
      setToast({ message: "PDF import failed. Please try again.", type: "error" })
      setImportingPdf(false)
    }
  }

  async function addTemplate() {
    if (!templateName.trim()) { setFormError("Enter template name"); return }
    setSaving(true); setFormError("")
    const res = await fetch("/api/checklist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "create_template", name: templateName.trim() }) })
    if (!res.ok) { const d = await res.json(); setFormError(d.error); setSaving(false); return }
    setTemplateName(""); setTemplateFrequency("job"); setShowAddTemplate(false); setSaving(false)
    router.refresh()
  }

  async function addItem(templateId: string) {
    if (!itemLabel.trim()) { setFormError("Enter item label"); return }
    setSaving(true); setFormError("")
    const res = await fetch("/api/checklist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "add_item", templateId, label: itemLabel.trim(), item_type: itemType, is_mandatory: itemMandatory, requires_photo: itemPhoto, requires_video: itemVideo, fail_note_required: itemFailNote, trade: multiTradeEnabled ? (itemTrade || null) : null }) })
    if (!res.ok) { const d = await res.json(); setFormError(d.error); setSaving(false); return }
    setItemLabel(""); setItemType("tick"); setItemMandatory(false); setItemPhoto(false); setItemVideo(false); setItemFailNote(false); setShowAddItem(null); setSaving(false); setItemTrade("")
    router.refresh()
  }

  async function deleteItem(itemId: string) {
    await fetch("/api/checklist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "delete_item", itemId }) })
    router.refresh()
  }

  async function saveEditTemplate(templateId: string) {
    await fetch("/api/checklist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "update_template", templateId, name: editTemplateName, frequency: editTemplateFrequency }) })
    setEditingTemplateId(null)
    router.refresh()
  }
  async function deleteTemplate(templateId: string) {
    if (!window.confirm("Delete this template and all its items?")) return
    await fetch("/api/checklist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "delete_template", templateId }) })
    router.refresh()
  }

  async function saveSchedule(userId: string) {
    await fetch("/api/admin/team/schedule", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId, sign_in_time: scheduleSignIn, sign_out_time: scheduleSignOut, working_days: scheduleDays })
    })
    setEditingScheduleId(null)
    router.refresh()
  }

  function openSchedule(m: any) {
    setEditingScheduleId(m.id)
    setScheduleSignIn(m.sign_in_time ? m.sign_in_time.slice(0,5) : "08:00")
    setScheduleSignOut(m.sign_out_time ? m.sign_out_time.slice(0,5) : "17:00")
    setScheduleDays(m.working_days || ["mon","tue","wed","thu","fri"])
  }

  const installers = teamMembers.filter((m: any) => isFieldOrSupervisor(m.role))
  const getAssigned = (jobId: string) => {
    const ids = localAssignments.filter((a: any) => a.job_id === jobId).map((a: any) => a.user_id)
    return teamMembers.filter((m: any) => ids.includes(m.id))
  }

  // Tab config lives in nav/tabs.ts as data. Only the live counts that fill in
  // each tab's badgeKey are resolved here.
  const tabBadgeCounts: TabBadgeCounts = { alerts: alerts.length, pendingQA: pendingQA.length }
  const badgeFor = (tab: AdminTab) => tabBadge(tab, tabBadgeCounts)

  const inp = "w-full bg-white border border-gray-200 rounded-xl px-4 py-3 text-gray-900 placeholder-gray-400 focus:outline-none focus:border-teal-400 text-sm"
  const card = "bg-white border border-gray-200 rounded-2xl overflow-hidden shadow-sm"
  const cardHeader = "flex items-center justify-between px-6 py-4 border-b border-gray-100"
  const sub = "text-gray-500"
  const btn = "bg-teal-400 hover:bg-teal-500 text-white font-bold rounded-xl px-5 py-2.5 text-sm transition-colors"
  const btnGhost = "bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-xl px-5 py-2.5 text-sm transition-colors"

  // Design-system field and chip classes. The legacy inp/card/btn constants above
  // are still referenced by the tabs that have not been restyled yet; each tab's
  // own commit moves it across and the last one removes them.
  const field = "w-full rounded-md border border-line-strong bg-canvas px-3 py-2 text-sm text-ink placeholder:text-ink-subtle transition-colors duration-fast ease-out focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent-ink/20"
  const fieldLabel = "mb-1.5 block text-xs font-medium text-ink-muted"
  const chip = "inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium bg-accent-wash text-accent-ink"
  const chipMuted = "inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium bg-surface-hover text-ink-muted"
  // Button classes matching the three Button variants, for the places a plain
  // <button> keeps its own handlers and swapping the element would be churn.
  const btnBase = "inline-flex items-center justify-center gap-2 rounded-md h-9 px-3.5 text-sm font-medium whitespace-nowrap transition-colors duration-fast ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-ink/30 disabled:opacity-45 disabled:pointer-events-none"
  const btnPrimary = btnBase + " bg-accent text-white shadow-elev hover:bg-accent-ink"
  const btnSecondary = btnBase + " bg-canvas text-ink border border-line-strong hover:bg-surface-hover"
  const panel = "border-t border-line pt-6"
  const itemTypeOptions = [
    { value: "tick", label: "Tick only" },
    { value: "photo", label: "Photo required" },
    { value: "pass_fail", label: "Pass / Fail" },
    { value: "measurement", label: "Measurement" },
  ]

  const roleColors: any = {
    admin: "bg-purple-50 text-purple-700",
    foreman: "bg-blue-50 text-blue-700",
    installer: "bg-gray-100 text-gray-600",
    subcontractor: "bg-orange-50 text-orange-700",
  }
  // Display label for a role value. NB: DB value 'foreman' is shown as "Supervisor".
  const roleLabel = (role: string) => (({
    installer: "Installer",
    foreman: "Supervisor",
    subcontractor: "Subcontractor",
    admin: "Admin",
    superadmin: "Superadmin",
    support: "Support",
  } as Record<string, string>)[role] || role)
  // Field roles use the PIN app and can be assigned to jobs. See lib/roles.ts.
  // The viewer is a superadmin if their role says so OR their own member record
  // carries the is_superadmin flag (transferred superadmins keep role 'admin').
  const viewerIsSuperadmin = userData?.role === "superadmin" || teamMembers.some((m: any) => m.id === userData?.id && m.is_superadmin === true)

  return (
    <AdminShell
      groups={visibleGroups.map(g => ({
        key: g.key,
        label: g.label,
        items: g.items.map(t => ({ ...t, badge: badgeFor(t) })),
      }))}
      activeId={activeTab}
      onSelect={switchTab}
      collapsed={sidebarCollapsed}
      onToggleCollapsed={() => setSidebarCollapsed(v => !v)}
      expandedGroups={expandedGroups}
      onToggleGroup={toggleGroup}
      onSiteCount={signins.length}
      companyName={company?.name}
      notificationCount={overviewData.unresolvedAlertCount}
      onNotifications={() => switchTab("alerts")}
      headerRight={
        <SettingsMenu
          user={user}
          userData={userData}
          company={company}
          onSiteRulesClick={() => setActiveTab("settings")}
          onBillingClick={() => switchTab("billing")}
        />
      }
      banner={
        <PaywallOverlay
          show={!!trialExpiredAndUnpaid}
          companyName={company?.name}
          currentPlan={company?.current_plan}
        />
      }
    >
      <div>

        {activeTab === "overview" && schemesEnabled && <SchemeAttentionPanel />}

        {activeTab === "overview" && (
          <DashboardTab
            overviewData={overviewData}
            teamMembers={teamMembers}
            pendingQA={pendingQA}
            currentUserId={userData?.id}
            plan={toPlan(company?.plan)}
            nowMs={nowMs}
            onNavigate={setActiveTab}
            captured={captured}
          />
        )}

        {activeTab === "analytics" && <AnalyticsTab companyId={userData.company_id} teamMembers={teamMembers} jobs={jobs} />}
        {/* No key={Date.now()}. ApprovalsTab fetches its own list on mount and
            ignores the pendingQA prop, so the key was a way to force a refetch --
            but it changed on EVERY parent render, remounting the tab constantly and
            discarding half-typed remedial notes. The conditional above already
            mounts it fresh each time the tab is opened, which is when a refetch is
            actually wanted. */}
        {activeTab === "approvals" && <ApprovalsTab pendingQA={pendingQA} onRefresh={() => router.refresh()} />}

        {activeTab === "jobs" && (
          <PageTransition>
            {!verticalAnswered && (
              <VerticalPrompt current={company?.vertical} onSaved={() => setVerticalAnswered(true)} />
            )}
            <PageHeader
              title="Jobs"
              description="Every site on the books, who is on it, and what is missing."
              actions={
                <>
                  <Button variant="ghost" size="sm" onClick={() => setShowJobsImport(true)}>Import CSV</Button>
                  <Button variant="primary" size="sm" data-testid="job-add" onClick={() => { setShowAddJob(true); setFormError("") }}>Add job</Button>
                </>
              }
            />

            <CsvImportModal
              open={showJobsImport}
              onClose={() => setShowJobsImport(false)}
              onSuccess={() => router.refresh()}
              title="Import jobs from CSV"
              endpoint="/api/admin/jobs/bulk-import"
              fields={[
                { key: "name", label: "Name", required: true, example: "14 The Parade" },
                { key: "address", label: "Address (blank if remote)", example: "14 The Parade" },
                { key: "postcode", label: "Postcode", example: "WD17 1AB" },
                { key: "contractor", label: "Contractor", example: "ABC Construction Ltd" },
                { key: "foreman_email", label: "Supervisor email", example: "" },
                { key: "shift_start_time", label: "Shift start time", example: "08:00" },
                { key: "sign_out_time", label: "Sign-out time", example: "17:00" },
                { key: "geofence_radius_metres", label: "Geofence radius (m)", example: "150" },
                { key: "distance_from_site_km", label: "Distance from site (km)", example: "" },
                { key: "start_date", label: "Start date", example: "2026-05-01" },
                { key: "end_date", label: "End date", example: "2026-05-15" },
              ]}
              templateFilename="vantro-jobs-template.csv"
              maxRows={200}
            />

            {staffingAlerts.length > 0 && (
              <Section
                title="Staffing alerts"
                actions={<span className="num text-xs text-ink-muted">{staffingAlerts.length} {staffingAlerts.length === 1 ? "job" : "jobs"}</span>}
              >
                <ul>
                  {staffingAlerts.slice(0, 5).map((r: any) => (
                    <li key={r.jobId} className="flex items-center justify-between gap-4 border-b border-line py-3 last:border-0">
                      <div className="flex min-w-0 flex-1 items-center gap-3">
                        <span className={"h-1.5 w-1.5 shrink-0 rounded-full " + (r.status === "missing" ? "bg-danger" : r.status === "partial" ? "bg-warn" : "bg-ink-subtle")} />
                        <div className="min-w-0">
                          <p className="truncate text-sm text-ink">{r.jobName}</p>
                          <p className="mt-0.5 truncate text-xs text-ink-muted">{summarizeJobStaffing(r)}</p>
                        </div>
                      </div>
                      <span className="shrink-0 text-xs text-ink-muted">{r.status}</span>
                    </li>
                  ))}
                </ul>
                {staffingAlerts.length > 5 && (
                  <p className="mt-2 text-xs text-ink-subtle">+ {staffingAlerts.length - 5} more</p>
                )}
              </Section>
            )}

            {showAddJob && (
              <Section title="New job" className="mt-8">
                <div className="space-y-4">
                  <div>
                    <label className={fieldLabel}>Job name</label>
                    <input data-testid="job-name" value={jobName} onChange={e => setJobName(e.target.value)} placeholder="Job name" className={field}/>
                  </div>
                  <div>
                    <label className={fieldLabel}>Address <span className="font-normal text-ink-subtle">(optional &mdash; the first sign-in pins the job by GPS)</span></label>
                    <div className="relative">
                      <input ref={addAddressRef} value={jobAddress} onChange={e => { setJobAddress(e.target.value); setJobPlaceSelected(false) }} placeholder="Start typing, then select from the dropdown" className={field}/>
                      {jobAddress && (
                        <span className={"absolute right-3 top-2.5 text-xs font-medium " + (jobPlaceSelected ? "text-accent-ink" : "text-danger")}>
                          {jobPlaceSelected ? "GPS verified" : "Select from dropdown"}
                        </span>
                      )}
                    </div>
                  </div>
                  <div>
                    <label className={fieldLabel}>Or paste a Google Maps link or coordinates</label>
                    <input
                      value={jobMapsPaste}
                      onChange={e => {
                        const v = e.target.value
                        setJobMapsPaste(v)
                        const coords = parseCoordsFromInput(v)
                        if (coords) { setJobLat(coords.lat as any); setJobLng(coords.lng as any); setJobPlaceSelected(true); setJobMapsPasteStatus("ok") }
                        else setJobMapsPasteStatus(v.trim() ? "fail" : "")
                      }}
                      placeholder="e.g. 50.9102,-2.1616 or maps.app.goo.gl/..."
                      data-testid="job-coords"
                      className={field}
                    />
                    {jobMapsPasteStatus === "ok" && <p className="mt-1.5 text-xs text-accent-ink">Coordinates set</p>}
                    {jobMapsPasteStatus === "fail" && <p className="mt-1.5 text-xs text-danger">Could not parse</p>}
                  </div>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div>
                      <label className={fieldLabel}>Distance from site (km)</label>
                      <input type="number" min="0" step="0.1" inputMode="decimal" value={jobDistanceKm} onChange={e => setJobDistanceKm(e.target.value)} placeholder="Optional, for remote sites" className={field}/>
                    </div>
                    <div>
                      <label className={fieldLabel}>Contractor (optional)</label>
                      <input value={jobContractor} onChange={e => setJobContractor(e.target.value)} placeholder="Contractor company name" className={field}/>
                    </div>
                    <div>
                      <label className={fieldLabel}>Geofence radius (optional)</label>
                      <select value={jobGeofenceRadius} onChange={e => setJobGeofenceRadius(e.target.value)} className={field}>
                        <option value="">Use company default</option>
                        {GEOFENCE_RADIUS_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                      </select>
                    </div>
                    <div />
                    <div>
                      <label className={fieldLabel}>Shift start time</label>
                      <input type="time" value={jobStartTime} onChange={e => setJobStartTime(e.target.value)} className={field}/>
                    </div>
                    <div>
                      <label className={fieldLabel}>Sign-out time (expected finish)</label>
                      <input type="time" value={jobSignOutTime} onChange={e => setJobSignOutTime(e.target.value)} className={field}/>
                    </div>
                  </div>
                  <div>
                    <label className={fieldLabel}>Assign team</label>
                    {teamMembers.filter((m: any) => isFieldOrSupervisor(m.role)).length === 0 ? (
                      <p className="text-sm text-ink-muted">No team yet. <button type="button" onClick={() => { setShowAddJob(false); setActiveTab("team") }} className="text-accent-ink underline underline-offset-2">Add team members first</button></p>
                    ) : (
                      <div className="mt-1 space-y-1">
                        {teamMembers.filter((m: any) => isFieldOrSupervisor(m.role)).map((m: any) => (
                          <label key={m.id} className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 transition-colors duration-fast ease-out hover:bg-surface-hover">
                            <input type="checkbox" checked={jobAssignedMembers?.includes(m.id) || false} onChange={e => setJobAssignedMembers((prev: string[]) => e.target.checked ? [...(prev||[]), m.id] : (prev||[]).filter((id: string) => id !== m.id))} className="h-4 w-4 accent-[var(--color-accent)]"/>
                            <span className="text-sm text-ink">{m.name}</span>
                            <span className="text-xs text-ink-subtle">{m.role}</span>
                          </label>
                        ))}
                      </div>
                    )}
                  </div>
                  <div>
                    <label className={fieldLabel}>Checklists (optional)</label>
                    {checklistTemplates.length === 0 ? (
                      <p className="text-sm text-ink-muted">No checklists yet. <button type="button" onClick={() => { setShowAddJob(false); setActiveTab("checklists") }} className="text-accent-ink underline underline-offset-2">Create a checklist first</button></p>
                    ) : (
                      <div className="mt-1 space-y-1">
                        {checklistTemplates.map((t: any) => (
                          <label key={t.id} className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 transition-colors duration-fast ease-out hover:bg-surface-hover">
                            <input type="checkbox" checked={jobTemplateIds?.includes(t.id) || false} onChange={e => setJobTemplateIds((prev: string[]) => e.target.checked ? [...(prev||[]), t.id] : (prev||[]).filter((id: string) => id !== t.id))} className="h-4 w-4 accent-[var(--color-accent)]"/>
                            <span className="text-sm text-ink">{t.name}</span>
                            {t.requires_approval && <span className={chip}>Approval</span>}
                            {t.audit_only && <span className={chipMuted}>Audit</span>}
                          </label>
                        ))}
                      </div>
                    )}
                  </div>
                  {/* trades_jobs_patched: add-job */}
                  {multiTradeEnabled && companyTrades.filter(t => t.enabled).length > 0 && (
                    <div className="pt-1">
                      <TradeMultiSelect
                        trades={companyTrades.filter(t => t.enabled)}
                        selected={jobRequiredTrades}
                        onChange={setJobRequiredTrades}
                        label="Trades required for this job"
                        helperText="Installers without these trades will see a warning when working on this job."
                      />
                    </div>
                  )}
                  {formError && <p className="text-sm text-danger">{formError}</p>}
                  <div className="flex gap-2 pt-1">
                    <Button variant="primary" data-testid="job-save" onClick={addJob} disabled={saving}>{saving ? "Saving..." : "Save job"}</Button>
                    <Button variant="ghost" onClick={() => setShowAddJob(false)}>Cancel</Button>
                  </div>
                </div>
              </Section>
            )}

            <Section className="mt-8">
              <div className="mb-4 flex flex-wrap gap-1.5">
                {["all","active","on_hold","completed","cancelled"].map((f: any) => (
                  <button key={f} onClick={() => setJobFilter(f)}
                    className={"rounded-md px-2.5 py-1 text-xs font-medium transition-colors duration-fast ease-out " + (jobFilter === f ? "bg-accent-wash text-accent-ink" : "text-ink-muted hover:bg-surface-hover hover:text-ink")}>
                    {f === "all" ? "All" : f === "on_hold" ? "On hold" : f.charAt(0).toUpperCase() + f.slice(1)}
                    <span className="num ml-1.5 text-ink-subtle">{f === "all" ? jobs.length : jobs.filter((j: any) => j.status === f).length}</span>
                  </button>
                ))}
              </div>
              {jobs.filter((j: any) => jobFilter === "all" || j.status === jobFilter).length === 0 ? (
                <EmptyState line="No jobs here yet." actionLabel="Add job" onAction={() => { setShowAddJob(true); setFormError("") }} />
              ) : (
                <motion.ul initial="hidden" animate="visible" variants={listVariants}>
                {jobs.filter((j: any) => jobFilter === "all" || j.status === jobFilter).map((j: any) => {
                const assigned = getAssigned(j.id)
                const isAssigning = assigningJobId === j.id
                const template = checklistTemplates.find((t) => t.id === j.checklist_template_id)
                return (
                  <motion.li key={j.id} variants={itemVariants} className="border-b border-line last:border-0">
                    <div className="flex items-start gap-4 py-4">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-ink">{j.name}</p>
                        <p className="mt-0.5 truncate text-xs text-ink-muted">{j.address}</p>
                        {j.distance_from_site_km != null && <p className="mt-0.5 text-xs text-ink-subtle">{j.distance_from_site_km} km from site</p>}
                        {j.contractor && <p className="mt-0.5 truncate text-xs text-ink-subtle">{j.contractor}</p>}
                        {(() => {
                          const gps = j.lat != null && j.lng != null
                          // Three states: unanchored (no GPS) / anchored by first installer / manually verified.
                          const state = !gps ? "none" : (j.gps_source === "installer" ? "anchored" : "verified")
                          const cfg = {
                            none: { cls: "text-ink-subtle", label: "No GPS yet", title: "No GPS location set — the first installer to sign in will anchor it" },
                            anchored: { cls: "text-warn", label: "GPS set on site", title: "Location anchored by the first installer to sign in" },
                            verified: { cls: "text-accent-ink", label: "GPS verified", title: "Location set/verified by an admin" },
                          }[state]
                          return (
                            <span className={"mt-1 inline-flex items-center gap-1 text-xs " + cfg.cls} title={cfg.title}>
                              <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5z"/></svg>
                              {cfg.label}
                            </span>
                          )
                        })()}
                        {((j.job_checklists || []).length > 0 || assigned.length > 0) && (
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            {(j.job_checklists || []).map((jc: any) => <span key={jc.template_id} className={chipMuted}>{checklistTemplates.find((t:any) => t.id === jc.template_id)?.name}</span>)}
                            {assigned.map((a: any) => <span key={a.id} className={chip}>{a.name}</span>)}
                          </div>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {(() => { const sr = staffingByJobId[j.id]; if (!sr || sr.status === "covered") return null; const cls = sr.status === "missing" ? "text-danger" : sr.status === "partial" ? "text-warn" : "text-ink-subtle"; return <span className={"text-xs font-medium " + cls} title={summarizeJobStaffing(sr)}>{sr.status === "missing" ? "Understaffed" : sr.status === "partial" ? "Partial" : "Trades not set"}</span> })()}
                        <span className={"text-xs " + (j.status === "active" ? "text-accent-ink" : "text-ink-subtle")}>{j.status}</span>
                        <Button variant="ghost" size="sm" onClick={() => { setEditingJobId(editingJobId === j.id ? null : j.id); setEditJobName(j.name); setEditJobAddress(j.address); setEditJobDistanceKm(j.distance_from_site_km != null ? String(j.distance_from_site_km) : ""); setEditJobContractor(j.contractor || ""); setEditJobGeofenceRadius(j.geofence_radius_metres != null ? String(j.geofence_radius_metres) : ""); setEditJobTemplateId(j.checklist_template_id || ""); setEditJobTemplateIds((j.job_checklists||[]).map((jc:any) => jc.template_id)); fetch('/api/admin/jobs/checklists?jobId='+j.id).then(r=>r.json()).then((d:any)=>{ if(d.templateIds) setEditJobTemplateIds(d.templateIds) }); setEditJobLat(j.lat ?? null); setEditJobLng(j.lng ?? null); setEditJobPlaceSelected(j.lat != null && j.lng != null); setEditJobStartTime(j.start_time ? j.start_time.slice(0, 5) : companyDefaultStart); setEditJobSignOutTime(j.sign_out_time ? j.sign_out_time.slice(0, 5) : companyDefaultSignOut); setEditJobRequiredTrades(Array.isArray(j.required_trades) ? j.required_trades : []); setEditJobAssignedMembers(getAssigned(j.id).map((m: any) => m.id)); setFormError("") }}>
                          {editingJobId === j.id ? "Cancel" : "Edit"}
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => setAssigningJobId(isAssigning ? null : j.id)}>
                          {isAssigning ? "Done" : "Assign"}
                        </Button>
                      </div>
                    </div>
                    {editingJobId === j.id && (
                      <div className="border-t border-line py-4">
                        <div className="space-y-3">
                          <h4 className="text-xs font-semibold uppercase tracking-wide text-ink-subtle">Edit job</h4>
                          <div>
                            <label className={fieldLabel}>Job name</label>
                            <input value={editJobName} onChange={e => setEditJobName(e.target.value)} placeholder="Job name" className={field}/>
                          </div>
                          <div>
                            <label className={fieldLabel}>Address</label>
                            <div className="relative">
                              <input ref={editAddressRef} value={editJobAddress} onChange={e => { setEditJobAddress(e.target.value); setEditJobPlaceSelected(false) }} placeholder="Start typing, then select from the dropdown" className={field}/>
                              <span className={"absolute right-3 top-2.5 text-xs font-medium " + (editJobPlaceSelected ? "text-accent-ink" : "text-danger")}>
                                {editJobPlaceSelected ? "GPS verified" : "Select from dropdown"}
                              </span>
                            </div>
                          </div>
                          <div>
                            <label className={fieldLabel}>Or paste a Google Maps link or coordinates</label>
                            <input
                              value={editJobMapsPaste}
                              onChange={e => {
                                const v = e.target.value
                                setEditJobMapsPaste(v)
                                const coords = parseCoordsFromInput(v)
                                if (coords) { setEditJobLat(coords.lat as any); setEditJobLng(coords.lng as any); setEditJobPlaceSelected(true); setEditJobMapsPasteStatus("ok") }
                                else setEditJobMapsPasteStatus(v.trim() ? "fail" : "")
                              }}
                              placeholder="e.g. 50.9102,-2.1616 or maps.app.goo.gl/..."
                              className={field}
                            />
                            {editJobMapsPasteStatus === "ok" && <p className="mt-1.5 text-xs text-accent-ink">Coordinates set</p>}
                            {editJobMapsPasteStatus === "fail" && <p className="mt-1.5 text-xs text-danger">Could not parse</p>}
                          </div>
                          {editJobLat != null && editJobLng != null && (
                            <div>
                              <label className={fieldLabel}>Map preview — drag the pin to fix the exact location</label>
                              <div ref={editMapRef} className="h-48 w-full overflow-hidden rounded-md border border-line" />
                            </div>
                          )}
                          <div className="grid gap-3 sm:grid-cols-2">
                            <div>
                              <label className={fieldLabel}>Distance from site (km)</label>
                              <input type="number" min="0" step="0.1" inputMode="decimal" value={editJobDistanceKm} onChange={e => setEditJobDistanceKm(e.target.value)} placeholder="Optional, for remote sites" className={field}/>
                            </div>
                            <div>
                              <label className={fieldLabel}>Contractor (optional)</label>
                              <input value={editJobContractor} onChange={e => setEditJobContractor(e.target.value)} placeholder="Contractor company name" className={field}/>
                            </div>
                            <div>
                              <label className={fieldLabel}>Geofence radius (optional)</label>
                              <select value={editJobGeofenceRadius} onChange={e => setEditJobGeofenceRadius(e.target.value)} className={field}>
                                <option value="">Use company default</option>
                                {GEOFENCE_RADIUS_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                              </select>
                            </div>
                            <div>
                              <label className={fieldLabel}>Status</label>
                              <select value={editJobStatus || j.status} onChange={e => setEditJobStatus(e.target.value)} className={field}>
                                <option value="active">Active</option>
                                <option value="on_hold">On hold</option>
                                <option value="completed">Completed</option>
                                <option value="cancelled">Cancelled</option>
                              </select>
                            </div>
                            <div>
                              <label className={fieldLabel}>Shift start time</label>
                              <input type="time" value={editJobStartTime} onChange={e => setEditJobStartTime(e.target.value)} className={field}/>
                            </div>
                            <div>
                              <label className={fieldLabel}>Sign-out time</label>
                              <input type="time" value={editJobSignOutTime} onChange={e => setEditJobSignOutTime(e.target.value)} className={field}/>
                            </div>
                          </div>
                          <div>
                            <label className={fieldLabel}>Assign team</label>
                            {teamMembers.filter((m: any) => isFieldOrSupervisor(m.role)).length === 0 ? (
                              <p className="text-sm text-ink-muted">No team yet. <button type="button" onClick={() => { setEditingJobId(null); setActiveTab("team") }} className="text-accent-ink underline underline-offset-2">Add team members first</button></p>
                            ) : (
                              <div className="mt-1 space-y-1">
                                {teamMembers.filter((m: any) => isFieldOrSupervisor(m.role)).map((m: any) => (
                                  <label key={m.id} className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 transition-colors duration-fast ease-out hover:bg-surface-hover">
                                    <input type="checkbox" checked={editJobAssignedMembers?.includes(m.id) || false} onChange={e => setEditJobAssignedMembers((prev: string[]) => e.target.checked ? [...(prev||[]), m.id] : (prev||[]).filter((id: string) => id !== m.id))} className="h-4 w-4 accent-[var(--color-accent)]"/>
                                    <span className="text-sm text-ink">{m.name}</span>
                                    <span className="text-xs text-ink-subtle">{m.role}</span>
                                  </label>
                                ))}
                              </div>
                            )}
                          </div>
                          {/* trades_jobs_patched: edit-job */}
                          {multiTradeEnabled && companyTrades.filter(t => t.enabled).length > 0 && (
                            <div>
                              <TradeMultiSelect
                                trades={companyTrades.filter(t => t.enabled)}
                                selected={editJobRequiredTrades}
                                onChange={setEditJobRequiredTrades}
                                label="Trades required"
                              />
                            </div>
                          )}
                          <div>
                            <label className={fieldLabel}>Checklists</label>
                            <div className="mt-1 space-y-1">
                              {checklistTemplates.map((t: any) => (
                                <label key={t.id} className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 transition-colors duration-fast ease-out hover:bg-surface-hover">
                                  <input type="checkbox" checked={editJobTemplateIds?.includes(t.id) || false} onChange={e => setEditJobTemplateIds((prev: string[]) => e.target.checked ? [...(prev||[]), t.id] : (prev||[]).filter((id: string) => id !== t.id))} className="h-4 w-4 accent-[var(--color-accent)]"/>
                                  <span className="text-sm text-ink">{t.name}</span>
                                  {t.requires_approval && <span className={chip}>Approval</span>}
                                  {t.audit_only && <span className={chipMuted}>Audit</span>}
                                </label>
                              ))}
                            </div>
                          </div>
                          {formError && <p className="text-sm text-danger">{formError}</p>}
                          <div className="flex gap-2 pt-1">
                            <Button variant="primary" onClick={() => updateJob(j.id)} disabled={saving}>{saving ? "Saving..." : "Save changes"}</Button>
                            <Button variant="ghost" onClick={() => setEditingJobId(null)}>Cancel</Button>
                            <Button variant="ghost" tone="danger" onClick={() => archiveJob(j.id, j.name)}>Archive</Button>
                          </div>
                          {/* Retention sits below the job's own fields and
                              saves separately, because the two are filled in
                              months apart: the job details on day one, the
                              practical completion date when the certificate
                              arrives. One Save for both would mean reopening
                              and re-saving the whole job to record a date. */}
                          {canSeeTab(companyPlan, "retention") && (
                            <JobRetentionCard job={j} onSaved={() => router.refresh()} />
                          )}
                          {schemesEnabled && can(companyPlan, "schemeRegistration") && (
                            <JobSchemeCard job={j} onSaved={() => router.refresh()} />
                          )}
                        </div>
                      </div>
                    )}
                    {isAssigning && (
                      <div className="border-t border-line py-4">
                        <div className="mb-3 flex items-center justify-between gap-4">
                          <p className="text-xs text-ink-muted">Click to assign or unassign</p>
                          <Button variant="ghost" size="sm" disabled={assigningAll} onClick={async () => { setAssigningAll(true); await fetch("/api/admin/assign-all", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jobId: j.id }) }); setAssigningAll(false); window.location.reload() }}>{assigningAll ? "Assigning..." : "Assign all installers"}</Button>
                        </div>
                        {installers.length === 0 ? <p className="text-sm text-ink-muted">No installers yet</p>
                        : <div className="flex flex-wrap gap-1.5">
                          {installers.map((m: any) => {
                            const isAssigned = localAssignments.some((a: any) => a.job_id === j.id && a.user_id === m.id)
                            return (
                              <button key={m.id} onClick={() => toggleAssignment(j.id, m.id)}
                                className={"inline-flex items-center gap-2 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors duration-fast ease-out " + (isAssigned ? "bg-accent text-white" : "border border-line-strong bg-canvas text-ink hover:bg-surface-hover")}>
                                <span className={"flex h-5 w-5 items-center justify-center rounded-full text-[10px] font-medium " + (isAssigned ? "bg-black/15 text-white" : "bg-accent-wash text-accent-ink")}>{m.initials}</span>
                                {m.name}
                              </button>
                            )
                          })}
                        </div>}
                      </div>
                    )}
                  </motion.li>
                )
              })}
                </motion.ul>
              )}
            </Section>
          </PageTransition>
        )}

        {activeTab === "team" && (
          <PageTransition>
            <PageHeader title="Team" description="Who works for you, what they can reach, and who is still to accept an invite." />
            {/* installer_limit_enforced_v1 banner */}
            {/* banner_data_source_fix_v1: read from company prop, not userData.companies */}

            {(() => {
              const limit = (company as any)?.installer_limit
              const active = teamMembers.filter((m: any) => (isFieldRole(m.role) || m.role === 'foreman') && m.is_active !== false).length
              if (limit && active > limit) {
                const over = active - limit
                return (
                  <div className="rounded-md border border-warn/30 bg-warn-wash p-4 text-sm text-warn flex items-start justify-between gap-4">
                    <div>
                      <strong>You're {over} over your plan limit of {limit} installers.</strong> Existing users will keep working. To add more, upgrade your plan or remove a user.
                    </div>
                    <button
                      onClick={handleOpenBillingPortal}
                      className="flex-shrink-0 bg-warn hover:bg-warn text-white text-xs font-semibold px-4 py-2 rounded-lg transition-colors whitespace-nowrap"
                    >
                      Upgrade plan →
                    </button>
                  </div>
                )
              }
              return null
            })()}
            {/* csv_import_v1 */}
            <div className="flex justify-end gap-2">
              <button onClick={() => setShowCsvImport(true)} className={btnSecondary}>Import CSV</button>
              <button onClick={() => { setShowAddMember(true); setFormError("") }} className={btnPrimary}>+ Add member</button>
            </div>
            {showCsvImport && (
              <div className="border-t border-line pt-6 space-y-4">
                <div className="flex items-start justify-between">
                  <div>
                    <h3 className="font-semibold">Import team from CSV</h3>
                    <p className="text-sm text-ink-muted">Upload a CSV with columns: name, email, role. Existing emails are skipped.</p>
                  </div>
                  <button onClick={downloadSampleCsv} className="text-sm text-accent-ink hover:underline">Download template</button>
                </div>
                {!csvResults && csvRows.length === 0 && (
                  <div>
                    <input
                      type="file"
                      accept=".csv,text/csv"
                      onChange={(e) => { const f = e.target.files?.[0]; if (f) handleCsvFile(f) }}
                      className="block w-full text-sm border border-line-strong rounded-md p-3"
                    />
                    {csvError && <p className="text-sm text-danger mt-2">{csvError}</p>}
                  </div>
                )}
                {!csvResults && csvRows.length > 0 && (
                  <div>
                    <p className="text-sm text-ink-muted mb-2">{csvRows.length} row(s) ready to import:</p>
                    <div className="border border-line-strong rounded-md max-h-64 overflow-y-auto">
                      <table className="w-full text-sm">
                        <thead className="bg-surface text-xs text-ink-muted">
                          <tr>
                            <th className="px-3 py-2 text-left">Name</th>
                            <th className="px-3 py-2 text-left">Email</th>
                            <th className="px-3 py-2 text-left">Role</th>
                          </tr>
                        </thead>
                        <tbody>
                          {csvRows.map((r, i) => (
                            <tr key={i} className="border-t border-line">
                              <td className="px-3 py-2">{r.name}</td>
                              <td className="px-3 py-2">{r.email}</td>
                              <td className="px-3 py-2">{r.role}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {csvError && <p className="text-sm text-danger mt-2">{csvError}</p>}
                    <div className="flex gap-3 mt-4">
                      <button onClick={bulkImport} disabled={csvImporting} className={btnPrimary}>
                        {csvImporting ? "Importing..." : `Import ${csvRows.length} member(s)`}
                      </button>
                      <button onClick={() => setCsvRows([])} className={btnSecondary}>Choose different file</button>
                      <button onClick={resetCsvImport} className={btnSecondary}>Cancel</button>
                    </div>
                  </div>
                )}
                {csvResults && (
                  <div>
                    <div className="flex gap-4 mb-3 text-sm">
                      <span className="text-accent-ink">Created: {csvResults.summary?.created || 0}</span>
                      <span className="text-ink-muted">Skipped: {csvResults.summary?.skipped || 0}</span>
                      <span className="text-danger">Errors: {csvResults.summary?.errored || 0}</span>
                    </div>
                    <div className="border border-line-strong rounded-md max-h-64 overflow-y-auto">
                      <table className="w-full text-sm">
                        <thead className="bg-surface text-xs text-ink-muted">
                          <tr>
                            <th className="px-3 py-2 text-left">Row</th>
                            <th className="px-3 py-2 text-left">Name</th>
                            <th className="px-3 py-2 text-left">Email</th>
                            <th className="px-3 py-2 text-left">Status</th>
                            <th className="px-3 py-2 text-left">Detail</th>
                          </tr>
                        </thead>
                        <tbody>
                          {(csvResults.results || []).map((r: any, i: number) => (
                            <tr key={i} className="border-t border-line">
                              <td className="px-3 py-2">{r.row}</td>
                              <td className="px-3 py-2">{r.name}</td>
                              <td className="px-3 py-2">{r.email}</td>
                              <td className={"px-3 py-2 " + (r.status === "created" ? "text-accent-ink" : r.status === "skipped" ? "text-ink-muted" : "text-danger")}>{r.status}</td>
                              <td className="px-3 py-2 text-ink-muted">{r.message || ""}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <div className="flex gap-3 mt-4">
                      <button onClick={resetCsvImport} className={btnPrimary}>Done</button>
                    </div>
                  </div>
                )}
              </div>
            )}
            {showAddMember && (
              <div className="border-t border-line pt-6 space-y-4">
                <h3 className="font-semibold">New team member</h3>
                <p className="text-sm text-ink-muted">They will receive an email invite to set up their account.</p>
                <input value={memberName} onChange={e => setMemberName(e.target.value)} placeholder="Full name" className={field}/>
                <input value={memberEmail} onChange={e => setMemberEmail(e.target.value)} placeholder="Email address" type="email" className={field}/>
                <div>
                  <label className="block text-sm font-medium text-ink-muted mb-1">Role</label>
                  <select value={memberRole} onChange={e => setMemberRole(e.target.value)} className={field}>
                    <option value="field">Installer - PIN app access only</option>
                    <option value="foreman">Supervisor - PIN app + alert emails</option>
                    <option value="subcontractor">Subcontractor - PIN app, sees only their assigned jobs</option>
                    {userData?.role === "superadmin" && (<option value="admin">Admin - full dashboard access (no PIN needed)</option>)}
                  </select>
                </div>
                {/* trades_team_patched */}
                {multiTradeEnabled && companyTrades.filter(t => t.enabled).length > 0 && (
                  <div>
                    <TradeMultiSelect
                      trades={companyTrades.filter(t => t.enabled)}
                      selected={memberTrades}
                      onChange={setMemberTrades}
                      label="Trades this person is qualified for"
                      helperText="They will see a warning if assigned to a job that needs trades they don't have."
                    />
                  </div>
                )}
                {formError && <p className="text-sm text-danger">{formError}</p>}
                <div className="flex gap-3">
                  <button onClick={addMember} disabled={saving} className={btnPrimary}>{saving ? "Saving..." : "Save and send invite"}</button>
                  <button onClick={() => setShowAddMember(false)} className={btnSecondary}>Cancel</button>
                </div>
              </div>
            )}
            {/* Team filters */}
            <div className="bg-canvas border border-line-strong rounded-md p-4 shadow-sm space-y-3">
              <div className="flex flex-wrap items-center gap-3">
                <input
                  type="text"
                  value={teamSearch}
                  onChange={e => setTeamSearch(e.target.value)}
                  placeholder="Search by name or email..."
                  className="flex-1 min-w-[200px] max-w-md border border-line-strong rounded-md px-3 py-2 text-sm focus:outline-none focus:border-accent"
                />
                {teamSearch && (
                  <button onClick={() => setTeamSearch("")} className="text-xs text-ink-muted hover:text-ink">Clear</button>
                )}
              </div>

              {/* Role chips */}
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-ink-muted mr-1">Role:</span>
                {(["all", "installer", "foreman", "subcontractor", "admin"] as const).map(r => {
                  const count = teamCounts.byRole[r] || 0
                  const active = teamRoleFilter === r
                  return (
                    <button
                      key={r}
                      onClick={() => setTeamRoleFilter(r)}
                      className={"text-xs px-3 py-1 rounded-full font-medium transition-colors " + (active ? "bg-accent-ink text-white" : "bg-surface-hover text-ink-muted hover:bg-surface-hover")}
                    >
                      {r === "all" ? "All" : roleLabel(r)} {count}
                    </button>
                  )
                })}
              </div>

              {/* Status chips */}
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-ink-muted mr-1">Status:</span>
                {(["all", "active", "inactive"] as const).map(s => {
                  const count = s === "all" ? teamMembers.length : s === "active" ? teamCounts.active : teamCounts.inactive
                  const active = teamStatusFilter === s
                  return (
                    <button
                      key={s}
                      onClick={() => setTeamStatusFilter(s)}
                      className={"text-xs px-3 py-1 rounded-full font-medium transition-colors " + (active ? "bg-accent-ink text-white" : "bg-surface-hover text-ink-muted hover:bg-surface-hover")}
                    >
                      {s === "all" ? "All" : s.charAt(0).toUpperCase() + s.slice(1)} {count}
                    </button>
                  )
                })}
              </div>

              {/* Trade chips - only show when multi-trade enabled and trades exist */}
              {multiTradeEnabled && companyTrades.filter(t => t.enabled).length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs text-ink-muted mr-1">Trade:</span>
                  <button
                    onClick={() => setTeamTradeFilter("all")}
                    className={"text-xs px-3 py-1 rounded-full font-medium transition-colors " + (teamTradeFilter === "all" ? "bg-accent-ink text-white" : "bg-surface-hover text-ink-muted hover:bg-surface-hover")}
                  >
                    All {teamMembers.length}
                  </button>
                  {companyTrades.filter(t => t.enabled).map(t => {
                    const count = teamCounts.byTrade[t.trade_key] || 0
                    const active = teamTradeFilter === t.trade_key
                    return (
                      <button
                        key={t.trade_key}
                        onClick={() => setTeamTradeFilter(t.trade_key)}
                        className={"text-xs px-3 py-1 rounded-full font-medium transition-colors " + (active ? "bg-accent-ink text-white" : "bg-surface-hover text-ink-muted hover:bg-surface-hover")}
                      >
                        {t.label} {count}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>

            <div className="mb-5">
              <EmailAlertPrefs />
            </div>
            <div className={panel}>
              <div className={cardHeader}>
                <span className="font-semibold">Team members</span>
                <span className="text-xs text-ink-muted ml-2">{filteredTeamMembers.length} of {teamMembers.length}</span>
              </div>
              {filteredTeamMembers.length === 0 ? <div className={"px-6 py-16 text-center " + sub}>{teamMembers.length === 0 ? "No team members yet" : "No matches"}</div>
              : (
                <>
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 p-4">
                    {filteredTeamMembers.map((m: any) => {
                      const isActive = m.is_active !== false
                      const isInstFm = isFieldOrSupervisor(m.role)
                      const memberTrades = Array.isArray(m.trades) ? m.trades : []
                      const tradeLabels = memberTrades.map((tk: string) => {
                        const t = companyTrades.find((ct: any) => ct.trade_key === tk)
                        return t ? t.label : tk
                      })
                      const menuOpen = openMenuMemberId === m.id
                      const roleBadgeCls = roleColors[m.role] || "bg-surface-hover text-ink-muted"
                      return (
                        <React.Fragment key={m.id}>
                        <div
                          className={"relative border rounded-md p-4 transition-colors flex flex-col min-h-[180px] " + (!isActive ? "bg-surface border-line-strong opacity-75" : (!m.pin_hash && isFieldRole(m.role)) ? "bg-danger-wash border-danger/30 hover:border-red-300" : "bg-canvas border-line-strong hover:border-accent")}
                        >
                          <div className="flex items-start gap-3 mb-3">
                            <div className={"w-10 h-10 rounded-full flex items-center justify-center font-bold flex-shrink-0 " + (isActive ? "bg-surface-hover text-ink" : "bg-surface-hover text-ink-subtle")}>
                              {m.initials}
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className={"font-semibold text-sm truncate " + (isActive ? "" : "text-ink-subtle")} title={m.name}>{m.name}</div>
                              <div className="text-xs text-ink-muted truncate" title={m.email}>{m.email || "No email"}</div>
                            </div>
                            <span className={"text-[10px] px-2 py-0.5 rounded-full font-medium flex-shrink-0 " + roleBadgeCls}>{roleLabel(m.role)}</span>
                          </div>

                          {(!isActive || (!m.pin_hash && isFieldRole(m.role))) && (
                            <div className="flex flex-wrap gap-1.5 mb-3">
                              {!isActive && <span className="text-[10px] px-2 py-0.5 rounded-full bg-warn-wash text-warn font-medium">Suspended</span>}
                              {!m.pin_hash && isFieldRole(m.role) && <span className="text-[10px] px-2 py-0.5 rounded-full bg-danger-wash text-danger font-medium">PIN not set</span>}
                            </div>
                          )}

                          {multiTradeEnabled && (isFieldOrSupervisor(m.role)) && (
                            <div className="flex flex-wrap gap-1 mb-3">
                              {tradeLabels.length > 0 ? (
                                tradeLabels.map((label: string, idx: number) => (
                                  <span key={idx} className="text-[10px] px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 font-medium">{label}</span>
                                ))
                              ) : (
                                <span className="text-[10px] px-2 py-0.5 rounded-full bg-surface-hover text-ink-muted border border-dashed border-line-strong">No trades set</span>
                              )}
                            </div>
                          )}

                          {/* Subject access and erasure, on the person's own
                              card: a request arrives as "Marek wants his data"
                              and the first move is to find Marek. */}
                          <WorkerDataRights
                            userId={m.id}
                            userName={m.name}
                            anonymisedAt={m.anonymised_at}
                            onErased={() => router.refresh()}
                          />

                          {/* Pay rate. Shown for anyone who can be on site and
                              therefore on a payroll export; admins are paid
                              outside this system. */}
                          {isInstFm && (
                            <div className="flex items-center justify-between gap-2 mb-3">
                              <span className="text-[10px] uppercase tracking-wide text-ink-subtle">Rate</span>
                              <TeamRateField
                                userId={m.id}
                                hourlyRate={m.hourly_rate != null ? Number(m.hourly_rate) : null}
                                companyDefaultRate={company?.default_hourly_rate != null ? Number(company.default_hourly_rate) : null}
                              />
                            </div>
                          )}

                          {isInstFm && (
                            <div className="flex items-center gap-2 pt-3 mt-auto border-t border-line">
                              <button
                                onClick={() => editingScheduleId === m.id ? setEditingScheduleId(null) : openSchedule(m)}
                                className={"flex-1 text-xs rounded-lg px-3 py-1.5 transition-colors " + (editingScheduleId === m.id ? "border border-accent text-accent-ink bg-accent-wash" : "border border-line-strong text-ink-muted hover:border-accent hover:text-accent-ink")}
                              >
                                {editingScheduleId === m.id ? "Close" : "Schedule"}
                              </button>
                              <div className="relative">
                                <button
                                  onClick={() => setOpenMenuMemberId(menuOpen ? null : m.id)}
                                  className="text-xs border border-line-strong text-ink-muted hover:border-line-strong rounded-lg px-2.5 py-1.5 transition-colors"
                                  aria-label="More actions"
                                >
                                  ...
                                </button>
                                {menuOpen && (
                                  <>
                                    <div
                                      className="fixed inset-0 z-10"
                                      onClick={() => setOpenMenuMemberId(null)}
                                    />
                                    <div className="absolute right-0 bottom-full mb-1 z-20 bg-canvas border border-line-strong rounded-md shadow-lg py-1 w-44">
                                      <button onClick={() => { resendInvite(m.email, m.name); setOpenMenuMemberId(null) }} className="w-full text-left text-xs px-3 py-2 hover:bg-surface">Resend invite</button>
                                      <button onClick={() => { resetPin(m.id); setOpenMenuMemberId(null) }} className="w-full text-left text-xs px-3 py-2 hover:bg-surface">Reset PIN</button>
                                      <button onClick={() => { toggleActive(m.id, isActive); setOpenMenuMemberId(null) }} className={"w-full text-left text-xs px-3 py-2 hover:bg-surface " + (isActive ? "text-amber-600" : "text-accent-ink")}>{isActive ? "Suspend" : "Reactivate"}</button>
                                      <div className="border-t border-line my-1"></div>
                                      <button onClick={() => { removeMember(m.id, m.auth_user_id, m.name); setOpenMenuMemberId(null) }} className="w-full text-left text-xs px-3 py-2 text-danger hover:bg-danger-wash">Remove</button>
                                    </div>
                                  </>
                                )}
                              </div>
                            </div>
                          )}
                          {/* Superadmin can delete ANY member (admin, subcontractor, installer,
                              foreman) — never themselves or the superadmin account. */}
                          {viewerIsSuperadmin && !m.is_superadmin && m.id !== userData?.id && (
                            <div className={"flex items-center gap-2 pt-3 border-t border-line " + (isInstFm ? "" : "mt-auto")}>
                              <button
                                onClick={() => removeMember(m.id, m.auth_user_id, m.name)}
                                className="flex-1 text-xs rounded-lg px-3 py-1.5 border border-danger/30 text-danger hover:bg-danger-wash transition-colors"
                              >
                                Delete
                              </button>
                            </div>
                          )}
                        </div>
                        {editingScheduleId === m.id && (
                          <div className="col-span-full bg-surface border border-line-strong rounded-md">
                            <MemberSchedule
                              member={m}
                              onSave={async (schedule) => {
                                await fetch("/api/admin/team/schedule", {
                                  method: "POST",
                                  headers: { "Content-Type": "application/json" },
                                  body: JSON.stringify({ userId: m.id, weekly_pattern: schedule })
                                })
                                setEditingScheduleId(null)
                                router.refresh()
                              }}
                              onCancel={() => setEditingScheduleId(null)}
                            />
                          </div>
                        )}
                      </React.Fragment>
                    )
                    })}
                  </div>


                </>
              )}
            </div>
          </PageTransition>
        )}
        {activeTab === "checklists" && (
          <div className="space-y-5">
            <div className="flex justify-end gap-2 items-center">
              <input ref={checklistPdfRef} type="file" accept="application/pdf,.pdf" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) importChecklistPdf(f); e.target.value = "" }} />
              <button onClick={() => checklistPdfRef.current?.click()} disabled={importingPdf} className={btnGhost} title="Upload a PDF checklist (e.g. Fieldwire) — Vantro builds the template automatically">{importingPdf ? "Reading PDF…" : "Import from PDF"}</button>
              <button onClick={() => { setShowAddTemplate(true); setFormError("") }} className={btn}>+ New template</button>
            </div>
            {showAddTemplate && (
              <div className="bg-white border border-teal-200 rounded-2xl p-6 space-y-4 shadow-sm">
                <h3 className="font-semibold">New checklist template</h3>
                <input value={templateName} onChange={e => setTemplateName(e.target.value)} placeholder="e.g. Glazing Installation QA" className={inp}/>
                <div>
                  <label className="block text-sm font-medium text-gray-600 mb-1">Frequency</label>
                  <select value={templateFrequency} onChange={e => setTemplateFrequency(e.target.value)} className={inp}>
                    <option value="job">Per job (QA)</option>
                    <option value="daily">Daily</option>
                    <option value="weekly">Weekly</option>
                    <option value="monthly">Monthly</option>
                    <option value="completion">Job completion</option>
                  </select>
                </div>
                {formError && <p className="text-sm text-red-500">{formError}</p>}
                <div className="flex gap-3">
                  <button onClick={addTemplate} disabled={saving} className={btn}>{saving ? "Saving..." : "Create template"}</button>
                  <button onClick={() => setShowAddTemplate(false)} className={btnGhost}>Cancel</button>
                </div>
              </div>
            )}
            {checklistTemplates.length === 0 ? (
              <div className={card}><div className={"px-6 py-16 text-center " + sub}>No checklist templates yet. Create one to attach to jobs.</div></div>
            ) : checklistTemplates.map((t: any) => (
              <div key={t.id} className={card}>
                <div className={cardHeader}>
                  <button onClick={() => toggleTemplate(t.id)} className="flex items-center gap-2 text-left flex-wrap min-w-0">
                    <svg className={"flex-shrink-0 text-gray-400 transition-transform " + (expandedTemplates.has(t.id) ? "rotate-90" : "")} width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M9 6l6 6-6 6" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                    <span className="font-semibold">{t.name}</span>
                    <span className="text-xs bg-teal-50 text-teal-600 px-2 py-0.5 rounded-full">{t.frequency === "job" || !t.frequency ? "Per job" : t.frequency.charAt(0).toUpperCase() + t.frequency.slice(1)}</span>
                    <span className={"text-sm " + sub}>{t.checklist_items?.length || 0} items</span>
                    {t.requires_approval && <span className="text-xs bg-purple-50 text-purple-700 px-2 py-0.5 rounded-full">Approval</span>}
                    {t.audit_only && <span className="text-xs bg-gray-100 text-gray-500 px-2 py-0.5 rounded-full">Audit only</span>}
                  </button>
                  <div className="flex gap-2 flex-wrap items-center">
                    <label className="flex items-center gap-1.5 cursor-pointer text-xs text-gray-600">
                      <input type="checkbox" checked={t.requires_approval || false} onChange={async e => { await fetch("/api/checklist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "update_template", templateId: t.id, requires_approval: e.target.checked, audit_only: t.audit_only || false }) }); window.location.reload() }} className="w-3.5 h-3.5 accent-teal-500"/>
                      Requires approval
                    </label>
                    <label className="flex items-center gap-1.5 cursor-pointer text-xs text-gray-600">
                      <input type="checkbox" checked={t.audit_only || false} onChange={async e => { await fetch("/api/checklist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "update_template", templateId: t.id, requires_approval: t.requires_approval || false, audit_only: e.target.checked }) }); window.location.reload() }} className="w-3.5 h-3.5 accent-teal-500"/>
                      Audit only
                    </label>
                    <button onClick={() => { setShowAddItem(t.id); setFormError(""); setExpandedTemplates(prev => new Set(prev).add(t.id)) }} className="text-sm bg-teal-50 text-teal-600 hover:bg-teal-100 border border-teal-200 rounded-xl px-3 py-1.5 font-medium">+ Add item</button>
                    <button onClick={() => { setEditingTemplateId(t.id); setEditTemplateName(t.name); setEditTemplateFrequency(t.frequency || "job") }} className="text-sm bg-gray-50 text-gray-600 hover:bg-gray-100 border border-gray-200 rounded-xl px-3 py-1.5 font-medium">Edit</button>
                    <button onClick={() => deleteTemplate(t.id)} className="text-sm bg-red-50 text-red-500 hover:bg-red-100 border border-red-200 rounded-xl px-3 py-1.5 font-medium">Delete</button>
                    {editingTemplateId === t.id && (<div className="w-full mt-3 p-3 bg-gray-50 rounded-xl border border-gray-200 flex flex-wrap gap-3 items-end"><div className="flex-1 min-w-[160px]"><label className="block text-xs font-medium text-gray-600 mb-1">Name</label><input value={editTemplateName} onChange={e => setEditTemplateName(e.target.value)} className="w-full border border-gray-200 rounded-lg px-3 py-1.5 text-sm" /></div><div><label className="block text-xs font-medium text-gray-600 mb-1">Frequency</label><select value={editTemplateFrequency} onChange={e => setEditTemplateFrequency(e.target.value)} className="border border-gray-200 rounded-lg px-3 py-1.5 text-sm"><option value="job">Per job (QA)</option><option value="daily">Daily</option><option value="weekly">Weekly</option><option value="monthly">Monthly</option></select></div><button onClick={() => saveEditTemplate(t.id)} className="text-sm bg-teal-500 text-white rounded-xl px-4 py-1.5 font-medium">Save</button><button onClick={() => setEditingTemplateId(null)} className="text-sm text-gray-500 px-3 py-1.5">Cancel</button></div>)}
                  </div>
                </div>
                {expandedTemplates.has(t.id) && showAddItem === t.id && (
                  <div className="px-6 py-5 border-b border-gray-100 bg-gray-50 space-y-3">
                    <h4 className="text-sm font-semibold">New checklist item</h4>
                    <input value={itemLabel} onChange={e => setItemLabel(e.target.value)} placeholder="Item label e.g. Check sealant cured" className={inp}/>
                    <div>
                      <label className="block text-sm font-medium text-gray-600 mb-1">Type</label>
                      <select value={itemType} onChange={e => setItemType(e.target.value)} className={inp}>
                        {itemTypeOptions.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                      </select>
                    </div>
                    {/* trades_checklist_patched */}
                    {multiTradeEnabled && companyTrades.filter(t => t.enabled).length > 0 && (
                      <div>
                        <label className="block text-sm font-medium text-gray-600 mb-1">Trade (optional)</label>
                        <select value={itemTrade} onChange={e => setItemTrade(e.target.value)} className={inp}>
                          <option value="">All trades</option>
                          {companyTrades.filter(t => t.enabled).map(t => (
                            <option key={t.trade_key} value={t.trade_key}>{t.label}</option>
                          ))}
                        </select>
                        <p className="text-xs text-gray-500 mt-1">Leave as "All trades" to show this item to every installer.</p>
                      </div>
                    )}
                    <div className="flex flex-wrap gap-4">
                      {[
                        { key: "mandatory", label: "Mandatory", state: itemMandatory, set: setItemMandatory },
                        { key: "photo", label: "Photo required", state: itemPhoto, set: setItemPhoto },
                        { key: "video", label: "Video required", state: itemVideo, set: setItemVideo },
                        { key: "failnote", label: "Note required on fail", state: itemFailNote, set: setItemFailNote },
                      ].map(opt => (
                        <label key={opt.key} className="flex items-center gap-2 cursor-pointer">
                          <input type="checkbox" checked={opt.state} onChange={e => opt.set(e.target.checked)} className="w-4 h-4 accent-teal-500"/>
                          <span className="text-sm text-gray-700">{opt.label}</span>
                        </label>
                      ))}
                    </div>
                    {formError && <p className="text-sm text-red-500">{formError}</p>}
                    <div className="flex gap-3">
                      <button onClick={() => addItem(t.id)} disabled={saving} className={btn}>{saving ? "Saving..." : "Add item"}</button>
                      <button onClick={() => setShowAddItem(null)} className={btnGhost}>Cancel</button>
                    </div>
                  </div>
                )}
                {expandedTemplates.has(t.id) && ((!t.checklist_items || t.checklist_items.length === 0) ? (
                  <div className={"px-6 py-8 text-center " + sub + " text-sm"}>No items yet</div>
                ) : t.checklist_items.sort((a: any, b: any) => a.sort_order - b.sort_order).map((item: any) => (
                  <div key={item.id} className="flex items-center gap-4 px-6 py-4 border-b border-gray-50 last:border-0">
                    <div className="flex-1">
                      <div className="font-medium text-sm">{item.label}</div>
                      <div className="flex gap-2 mt-1 flex-wrap">
                        <span className="text-xs bg-gray-100 text-gray-600 px-2 py-0.5 rounded-full">{itemTypeOptions.find(o => o.value === item.item_type)?.label || item.item_type}</span>
                        {item.trade && <span className="text-xs bg-teal-50 text-teal-700 px-2 py-0.5 rounded-full font-medium">{companyTrades.find(t => t.trade_key === item.trade)?.label || item.trade}</span>}
                        {item.hold_point && <span className="text-xs bg-amber-100 text-amber-800 px-2 py-0.5 rounded-full font-semibold">⛔ Hold point</span>}
                        {item.is_mandatory && <span className="text-xs bg-red-50 text-red-500 px-2 py-0.5 rounded-full">Mandatory</span>}
                        {item.requires_photo && <span className="text-xs bg-blue-50 text-blue-600 px-2 py-0.5 rounded-full">Photo</span>}
                        {item.requires_video && <span className="text-xs bg-purple-50 text-purple-600 px-2 py-0.5 rounded-full">Video</span>}
                        {item.fail_note_required && <span className="text-xs bg-amber-50 text-amber-600 px-2 py-0.5 rounded-full">Note on fail</span>}
                      </div>
                    </div>
                    <button onClick={() => deleteItem(item.id)} className={"text-xs " + sub + " hover:text-red-500 transition-colors"}>Remove</button>
                  </div>
                )))}
              </div>
            ))}
          </div>
        )}

        {activeTab === "diary" && (
          <div className={card}>
            <div className={cardHeader + " flex-col items-stretch gap-3"}>
              <div className="flex items-center justify-between flex-wrap gap-3">
                <span className="font-semibold">Site diary - all jobs</span>
                <div className="flex items-center gap-3">
                  <span className={"text-sm " + sub}>{diaryEntries.length} entries</span>
                  <button onClick={() => router.refresh()} className={"text-xs border border-gray-200 rounded-lg px-3 py-1.5 " + sub + " hover:text-gray-900"}>Refresh</button>
                </div>
              </div>
              <DiaryInsights />
              <div className="flex items-center gap-2 flex-wrap">
                <input
                  value={diarySearch}
                  onChange={e => setDiarySearch(e.target.value)}
                  placeholder="Search installer, job, or note..."
                  className="flex-1 min-w-[200px] bg-gray-50 border border-gray-200 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:border-teal-400"
                />
                <select
                  value={diaryJobFilter}
                  onChange={e => setDiaryJobFilter(e.target.value)}
                  className="bg-gray-50 border border-gray-200 rounded-lg px-3 py-1.5 text-sm text-gray-700 focus:outline-none focus:border-teal-400"
                >
                  <option value="all">All jobs</option>
                  {Array.from(new Set(diaryEntries.map((d: any) => d.jobs?.name).filter(Boolean))).sort().map((name: any) => (
                    <option key={name} value={name}>{name}</option>
                  ))}
                </select>
                {(['all','blocker','issue','variation','photos','videos','today','7d','30d'] as const).map(f => {
                  const label = f === 'all' ? 'All' : f === 'blocker' ? 'Blockers' : f === 'issue' ? 'Issues' : f === 'variation' ? 'Variations' : f === 'photos' ? 'With photos' : f === 'videos' ? 'With videos' : f === 'today' ? 'Today' : f === '7d' ? 'Last 7d' : 'Last 30d'
                  return (
                    <button
                      key={f}
                      onClick={() => setDiaryFilter(f)}
                      className={"text-xs px-3 py-1.5 rounded-full border " + (diaryFilter === f ? "bg-teal-500 text-white border-teal-500 font-semibold" : "bg-white text-gray-600 border-gray-200 hover:border-gray-300")}
                    >
                      {label}
                    </button>
                  )
                })}
              </div>
            </div>
            {(() => {
              const now = nowMs
              const q = diarySearch.trim().toLowerCase()
              const filtered = diaryEntries.filter((d: any) => {
                if (diaryJobFilter !== 'all' && (d.jobs?.name || '') !== diaryJobFilter) return false
                if (diaryFilter === 'blocker' && d.ai_alert_type !== 'blocker') return false
                if (diaryFilter === 'issue' && d.ai_alert_type !== 'issue') return false
                if (diaryFilter === 'variation' && !d.ai_variation_detected) return false
                if (diaryFilter === 'photos' && (!d.photo_urls || d.photo_urls.length === 0)) return false
                if (diaryFilter === 'videos' && !d.video_url) return false
                if (diaryFilter === 'today') {
                  const startOfDay = new Date()
                  startOfDay.setHours(0,0,0,0)
                  if (new Date(d.created_at).getTime() < startOfDay.getTime()) return false
                }
                if (diaryFilter === '7d' && new Date(d.created_at).getTime() < now - 7*86400000) return false
                if (diaryFilter === '30d' && new Date(d.created_at).getTime() < now - 30*86400000) return false
                if (q) {
                  const hay = [
                    d.users?.name || '',
                    d.jobs?.name || '',
                    d.entry_text || '',
                    d.ai_summary || '',
                  ].join(' ').toLowerCase()
                  if (!hay.includes(q)) return false
                }
                return true
              })
              if (diaryEntries.length === 0) {
                return <div className={"px-6 py-16 text-center " + sub}>No diary entries yet</div>
              }
              if (filtered.length === 0) {
                return <div className={"px-6 py-16 text-center " + sub}>No entries match this filter</div>
              }
              return filtered.map((d: any) => {
                const hasText = d.entry_text && d.entry_text.trim().length > 0
                const hasPhotos = d.photo_urls && d.photo_urls.length > 0
                const hasVideo = !!d.video_url
                return (
                  <div key={d.id} className={"px-6 py-5 border-b border-gray-50 last:border-0" + (d.ai_alert_type === 'blocker' ? ' border-l-4 border-l-red-400' : d.ai_alert_type === 'issue' ? ' border-l-4 border-l-amber-400' : d.ai_variation_detected ? ' border-l-4 border-l-purple-400' : '')}>
                    <div className="flex items-start gap-4">
                      <div className="w-9 h-9 rounded-full bg-gray-100 flex items-center justify-center text-sm font-bold flex-shrink-0">{d.users?.initials || "?"}</div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 mb-1 flex-wrap">
                          <span className="font-semibold text-sm">{d.users?.name || "Unknown"}</span>
                          <span className="text-xs font-medium text-gray-700">{d.jobs?.name || "Unknown job"}</span>
                          <span className={"text-xs " + sub}>{formatIn(d.created_at, { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
                          {d.ai_alert_type === 'blocker' && <span className="text-xs bg-red-50 text-red-600 border border-red-200 px-2 py-0.5 rounded-full font-bold">BLOCKER</span>}
                          {d.ai_alert_type === 'issue' && <span className="text-xs bg-amber-50 text-amber-600 border border-amber-200 px-2 py-0.5 rounded-full font-semibold">ISSUE</span>}
                          {d.ai_variation_detected && <span className="text-xs bg-purple-50 text-purple-700 border border-purple-200 px-2 py-0.5 rounded-full font-bold" title="AI detected this as a possible client variation">VARIATION</span>}
                        </div>
                        {hasText ? (
                          <p className="text-sm text-gray-700 whitespace-pre-wrap break-words">{d.entry_text}</p>
                        ) : (
                          <p className="text-sm text-gray-400 italic">(no notes)</p>
                        )}
                        {d.ai_summary && d.ai_summary !== d.entry_text && (
                          <p className="text-xs text-gray-500 italic mt-1">{d.ai_summary}</p>
                        )}
                        {hasPhotos && (
                          <div className="flex gap-2 mt-2 flex-wrap">
                            {d.photo_urls.map((url: string, i: number) => (
                              <button key={i} onClick={() => setLightboxUrl(url)} className="focus:outline-none relative">
                                <img
                                  src={url}
                                  className="w-16 h-16 object-cover rounded-lg border border-gray-200 hover:border-teal-400 transition-colors"
                                  alt=""
                                  onError={(e) => {
                                    const img = e.currentTarget
                                    img.style.display = 'none'
                                    const ph = img.nextElementSibling as HTMLElement | null
                                    if (ph) ph.style.display = 'flex'
                                  }}
                                />
                                <span style={{display:'none'}} className="w-16 h-16 rounded-lg border border-dashed border-gray-300 bg-gray-50 text-[10px] text-gray-400 items-center justify-center text-center px-1">Photo unavailable</span>
                              </button>
                            ))}
                          </div>
                        )}
                        {hasVideo && (
                          <div className="mt-2">
                            <iframe src={playableVideoUrl(d.video_url) || undefined} className="w-full max-w-sm aspect-video rounded-lg border border-gray-200" allow="accelerometer; gyroscope; autoplay; encrypted-media; picture-in-picture" allowFullScreen />
                          </div>
                        )}
                        {(d.reply || localReplies[d.id]) && (
                          <div className="mt-3 bg-teal-50 border border-teal-100 rounded-lg px-3 py-2">
                            <div className="flex items-center gap-2 mb-1">
                              <span className="text-xs bg-teal-500 text-white px-2 py-0.5 rounded-full font-semibold">Replied</span>
                              {d.replied_at && <span className="text-xs text-teal-700">{formatIn(d.replied_at, { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}</span>}
                            </div>
                            <p className="text-sm text-teal-900">{d.reply || localReplies[d.id]}</p>
                          </div>
                        )}
                      </div>
                      {!(d.reply || localReplies[d.id]) && (
                        <button onClick={() => { setReplyingDiary(replyingDiary === d.id ? null : d.id); setDiaryReply("") }} className="text-xs border border-gray-200 text-gray-500 hover:border-teal-300 hover:text-teal-600 rounded-lg px-3 py-1.5 flex-shrink-0">Reply</button>
                      )}
                    </div>
                    {replyingDiary === d.id && (
                      <div className="mt-3 flex gap-2 ml-13">
                        <input value={diaryReply} onChange={e => setDiaryReply(e.target.value)} placeholder="Send a message to the installer..." className="flex-1 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-teal-400" onKeyDown={e => e.key === "Enter" && replyToDiary(d.id, d.user_id)} />
                        <button onClick={() => replyToDiary(d.id, d.user_id)} disabled={replySending} className="bg-teal-400 hover:bg-teal-500 text-white rounded-lg px-4 py-2 text-sm font-semibold disabled:opacity-50">{replySending ? "Sending..." : "Send"}</button>
                      </div>
                    )}
                  </div>
                )
              })
            })()}
          </div>
        )}

        {activeTab === "performance" && (<ComplianceTab companyId={userData.company_id} teamMembers={teamMembers} />)}
        {activeTab === "payroll" && (
          <div>
            <div className="flex justify-end mb-4">
              <button onClick={() => setShowPayrollExport(true)} className="px-4 py-2 bg-teal-500 hover:bg-teal-600 text-white rounded-xl text-sm font-semibold">Export to CSV</button>
            </div>
            <PayrollTab teamMembers={teamMembers} defaultHourlyRate={company?.default_hourly_rate != null ? Number(company.default_hourly_rate) : null} />
            <PayrollExportModal open={showPayrollExport} onClose={() => setShowPayrollExport(false)} />
          </div>
        )}
        {activeTab === "sites" && <SitesTab />}
        {activeTab === "trades" && <TradesTab />}
        {activeTab === "subcontractors" && <SubcontractorsSection />}
        {activeTab === "audit" && <AuditTab jobs={jobs} plan={toPlan(company?.plan)} />}
        {activeTab === "map" && <MapTab />}
        {activeTab === "walkthroughs" && <WalkthroughsTab />}
          {activeTab === "progress" && <JobProgressTab />}
          {activeTab === "defects" && <DefectsTab />}
        {activeTab === "schedule" && <ScheduleTab />}
        {activeTab === "calendar" && <CalendarTab />}
        {activeTab === "billing" && (
          <BillingTab
            company={company}
            teamMembers={teamMembers}
            support={support}
            onOpenSupportTab={() => setActiveTab("support")}
            onOpenPortal={handleOpenBillingPortal}
          />
        )}
        {activeTab === "toolbox" && <ToolboxTalksTab jobs={jobs.map((j: any) => ({ id: j.id, name: j.name }))} />}
        {activeTab === "rams" && <RamsTab jobs={jobs.map((j: any) => ({ id: j.id, name: j.name }))} />}
        {activeTab === "incidents" && <IncidentsTab />}
        {activeTab === "retention" && <RetentionTab />}
        {activeTab === "variations" && <VariationsTab />}
        {activeTab === "settings" && <SettingsTab isSuperadmin={viewerIsSuperadmin} schemesEnabled={schemesEnabled} />}

        {activeTab === "support" && <SupportTab />}

        {activeTab === "alerts" && (
          <div className={card}>
            <div className={cardHeader + " flex items-center justify-between flex-wrap gap-3"}>
              <span className="font-semibold">Alerts</span>
              <div className="flex items-center gap-2 flex-wrap">
                {(['all','blocker','issue','today','7d','30d'] as const).map(f => {
                  const filtered = liveAlerts.filter((a: any) => {
                    if (f === 'all') return true
                    if (f === 'blocker') return a.alert_type === 'blocker'
                    if (f === 'issue') return a.alert_type === 'issue'
                    const ts = new Date(a.created_at).getTime()
                    if (f === 'today') {
                      const sod = new Date(); sod.setHours(0,0,0,0)
                      return ts >= sod.getTime()
                    }
                    if (f === '7d') return ts > nowMs - 7*86400000
                    if (f === '30d') return ts > nowMs - 30*86400000
                    return true
                  })
                  const count = filtered.length
                  const label = f === 'all' ? 'All' : f === 'blocker' ? 'Blockers' : f === 'issue' ? 'Issues' : f === 'today' ? 'Today' : f === '7d' ? 'Last 7d' : 'Last 30d'
                  return (
                    <button key={f} onClick={() => setAlertFilter(f)} className={"text-xs px-3 py-1.5 rounded-full border " + (alertFilter === f ? "bg-teal-500 text-white border-teal-500 font-semibold" : "bg-white text-gray-600 border-gray-200 hover:border-gray-300")}>
                      {label} {count > 0 && <span className="ml-1 opacity-80">({count})</span>}
                    </button>
                  )
                })}
              </div>
            </div>
            {(() => {
              const filtered = liveAlerts.filter((a: any) => {
                if (alertFilter === 'all') return true
                if (alertFilter === 'blocker') return a.alert_type === 'blocker'
                if (alertFilter === 'issue') return a.alert_type === 'issue'
                const ts = new Date(a.created_at).getTime()
                if (alertFilter === 'today') {
                  const sod = new Date(); sod.setHours(0,0,0,0)
                  return ts >= sod.getTime()
                }
                if (alertFilter === '7d') return ts > nowMs - 7*86400000
                if (alertFilter === '30d') return ts > nowMs - 30*86400000
                return true
              })
              if (filtered.length === 0) {
                return <div className={"px-6 py-16 text-center " + sub}>No alerts match this filter</div>
              }
              // Group by job
              const byJob: Record<string, any[]> = {}
              filtered.forEach((a: any) => {
                const jobName = a.jobs?.name || 'Unknown job'
                if (!byJob[jobName]) byJob[jobName] = []
                byJob[jobName].push(a)
              })
              // If more than 3 jobs, show grouped view; else flat list
              const jobNames = Object.keys(byJob)
              if (jobNames.length > 3) {
                return (
                  <div>
                    {jobNames.map((jobName) => {
                      const group = byJob[jobName]
                      const isExpanded = expandedJobGroups.has(jobName)
                      const blockerCount = group.filter(a => a.alert_type === 'blocker').length
                      const issueCount = group.filter(a => a.alert_type === 'issue').length
                      return (
                        <div key={jobName} className="border-b border-gray-50 last:border-0">
                          <button
                            onClick={() => {
                              const s = new Set(expandedJobGroups)
                              if (s.has(jobName)) s.delete(jobName); else s.add(jobName)
                              setExpandedJobGroups(s)
                            }}
                            className="w-full px-6 py-4 flex items-center justify-between hover:bg-gray-50 text-left"
                          >
                            <div className="flex items-center gap-3 flex-wrap">
                              <span className="text-gray-400 text-sm">{isExpanded ? 'v' : '>'}</span>
                              <span className="font-semibold text-gray-700">{jobName}</span>
                              {blockerCount > 0 && <span className="text-xs bg-red-50 text-red-600 border border-red-200 px-2 py-0.5 rounded-full font-bold">{blockerCount} BLOCKER{blockerCount > 1 ? 'S' : ''}</span>}
                              {issueCount > 0 && <span className="text-xs bg-amber-50 text-amber-600 border border-amber-200 px-2 py-0.5 rounded-full font-semibold">{issueCount} ISSUE{issueCount > 1 ? 'S' : ''}</span>}
                            </div>
                            <span className="text-xs text-gray-400">{group.length} alert{group.length > 1 ? 's' : ''}</span>
                          </button>
                          {isExpanded && group.map((a: any) => (
                            <div key={a.id} className={"px-6 py-4 bg-gray-50/50 border-t border-gray-100" + (a.alert_type === "blocker" ? " border-l-4 border-l-red-400" : a.alert_type === "issue" ? " border-l-4 border-l-amber-400" : "")}>
                              <div className="flex items-start justify-between gap-4">
                                <div className="flex-1">
                                  <div className="flex items-center gap-2 mb-1 flex-wrap">
                                    {a.alert_type === "blocker" && <span className="text-xs bg-red-50 text-red-600 border border-red-200 px-2 py-0.5 rounded-full font-bold">BLOCKER</span>}
                                    {a.alert_type === "issue" && <span className="text-xs bg-amber-50 text-amber-600 border border-amber-200 px-2 py-0.5 rounded-full font-semibold">ISSUE</span>}
                                    {a.users?.name && <span className="text-xs text-gray-500">logged by {a.users.name}</span>}
                                    <span className={"text-xs " + sub}>{formatIn(a.created_at, { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}</span>
                                  </div>
                                  <div className="text-sm text-gray-700">{a.message}</div>
                                </div>
                                <button onClick={() => { setResolvingAlert(resolvingAlert === a.id ? null : a.id); setResolutionNote("") }} className="text-sm bg-teal-50 text-teal-600 border border-teal-200 hover:bg-teal-100 rounded-lg px-3 py-1.5 flex-shrink-0 font-medium">Resolve</button>
                              </div>
                              {resolvingAlert === a.id && (
                                <div className="mt-3 flex gap-2">
                                  <input value={resolutionNote} onChange={e => setResolutionNote(e.target.value)} placeholder="Enter resolution note..." className="flex-1 bg-white border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-teal-400" onKeyDown={e => e.key === "Enter" && resolveAlert(a.id)} />
                                  <button onClick={() => resolveAlert(a.id)} disabled={saving} className="bg-teal-400 hover:bg-teal-500 text-white rounded-lg px-4 py-2 text-sm font-semibold disabled:opacity-50">{saving ? "Sending..." : "Send & resolve"}</button>
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )
                    })}
                  </div>
                )
              }
              // Flat list view (3 or fewer jobs)
              return filtered.map((a: any) => (
                <div key={a.id} className={"px-6 py-5 border-b border-gray-50 last:border-0" + (a.alert_type === "blocker" ? " border-l-4 border-l-red-400" : a.alert_type === "issue" ? " border-l-4 border-l-amber-400" : "")}>
                  <div className="flex items-start justify-between gap-4">
                    <div className="flex-1">
                      <div className="flex items-center gap-2 mb-1 flex-wrap">
                        {a.alert_type === "blocker" && <span className="text-xs bg-red-50 text-red-600 border border-red-200 px-2 py-0.5 rounded-full font-bold">BLOCKER</span>}
                        {a.alert_type === "issue" && <span className="text-xs bg-amber-50 text-amber-600 border border-amber-200 px-2 py-0.5 rounded-full font-semibold">ISSUE</span>}
                        <span className={"text-xs font-semibold " + (a.alert_type === "blocker" ? "text-red-600" : "text-gray-700")}>{a.jobs?.name}</span>
                        {a.users?.name && <span className="text-xs text-gray-400">logged by {a.users.name}</span>}
                        <span className={"text-xs " + sub}>{formatIn(a.created_at, { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
                      </div>
                      <div className="text-sm text-gray-700">{a.message}</div>
                      {Array.isArray(a.diary_entries?.photo_urls) && a.diary_entries.photo_urls.length > 0 && (
                        <div className="flex flex-wrap gap-2 mt-2">
                          {a.diary_entries.photo_urls.map((url: string, i: number) => (
                            <a key={i} href={url} target="_blank" rel="noopener noreferrer">
                              <img src={url} alt="Site photo" className="w-20 h-20 object-cover rounded-lg border border-gray-200 hover:border-teal-300 transition-colors"/>
                            </a>
                          ))}
                        </div>
                      )}
                      {a.diary_entries?.video_url && (
                        <div className="mt-2">
                          <iframe src={playableVideoUrl(a.diary_entries.video_url) || undefined} allow="accelerometer; gyroscope; autoplay; encrypted-media; picture-in-picture;" allowFullScreen className="w-full max-w-md aspect-video rounded-lg border border-gray-200 bg-black"/>
                        </div>
                      )}
                    </div>
                    <button onClick={() => { setResolvingAlert(resolvingAlert === a.id ? null : a.id); setResolutionNote("") }} className="text-sm bg-teal-50 text-teal-600 border border-teal-200 hover:bg-teal-100 rounded-lg px-3 py-1.5 flex-shrink-0 font-medium">Resolve</button>
                  </div>
                  {resolvingAlert === a.id && (
                    <div className="mt-3 flex gap-2">
                      <input value={resolutionNote} onChange={e => setResolutionNote(e.target.value)} placeholder="Enter resolution note - sent to installer..." className="flex-1 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-teal-400" onKeyDown={e => e.key === "Enter" && resolveAlert(a.id)} />
                      <button onClick={() => resolveAlert(a.id)} disabled={saving} className="bg-teal-400 hover:bg-teal-500 text-white rounded-lg px-4 py-2 text-sm font-semibold disabled:opacity-50">{saving ? "Sending..." : "Send & resolve"}</button>
                    </div>
                  )}
                </div>
              ))
            })()}
          </div>
        )}

          {activeTab === 'alerts' && resolvedAlerts && resolvedAlerts.length > 0 && (
            <div className={card + " mt-4"}>
              <button
                onClick={() => setShowResolved(!showResolved)}
                className="w-full px-6 py-4 flex items-center justify-between hover:bg-gray-50 text-left"
              >
                <span className="font-semibold text-gray-500">{showResolved ? 'v' : '>'} Resolved alerts ({resolvedAlerts.length})</span>
                <span className="text-xs text-gray-400">{showResolved ? 'Hide' : 'Show'}</span>
              </button>
              {showResolved && resolvedAlerts.map((a: any) => (
                <div key={a.id} className="px-6 py-4 border-b border-gray-50 last:border-0 opacity-70">
                  <div className="flex items-start gap-3">
                    <div className="flex-1">
                      <div className="flex items-center gap-2 mb-1 flex-wrap">
                        {a.alert_type === "blocker" && <span className="text-xs bg-red-50 text-red-400 border border-red-100 px-2 py-0.5 rounded-full font-bold">BLOCKER</span>}
                        {a.alert_type === "issue" && <span className="text-xs bg-amber-50 text-amber-400 border border-amber-100 px-2 py-0.5 rounded-full">ISSUE</span>}
                        <span className="text-xs font-medium text-gray-500">{a.jobs?.name}</span>
                        <span className={"text-xs " + sub}>{a.users?.name}</span>
                        <span className={"text-xs " + sub}>{formatIn(a.created_at, { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}</span>
                      </div>
                      <p className="text-sm text-gray-500">{a.message}</p>
                      {a.resolution_note && (
                        <div className="mt-2 bg-teal-50 border border-teal-100 rounded-lg px-3 py-2 text-xs text-teal-700">
                          <strong>Resolution:</strong> {a.resolution_note} <span className="text-gray-400 ml-2">{a.resolved_at ? formatIn(a.resolved_at, { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : ""}</span>
                        </div>
                      )}
                    </div>
                    <span className="text-xs bg-green-50 text-green-600 border border-green-200 px-2 py-0.5 rounded-full flex-shrink-0">Resolved</span>
                  </div>
                </div>
              ))}
            </div>
          )}


        </div>

    {lightboxUrl && (
      <div onClick={() => setLightboxUrl(null)} className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-8 cursor-pointer">
        <img src={lightboxUrl} className="max-w-full max-h-full object-contain rounded-lg" alt="" />
        <button onClick={() => setLightboxUrl(null)} className="absolute top-4 right-4 text-white text-3xl font-bold hover:text-gray-300">x</button>
      </div>
    )}
    </AdminShell>
  )
}
