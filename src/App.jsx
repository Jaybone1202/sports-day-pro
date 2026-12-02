import React, { useState, useEffect, useCallback } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import * as pdfjsLib from 'pdfjs-dist';
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).href;

import { createClient } from '@supabase/supabase-js';
const supabaseUrl = import.meta.env.VITE_SUPABASE_URL || '';
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY || '';
export const supabase = createClient(supabaseUrl, supabaseAnonKey);

// PostgREST caps each response at 1000 rows regardless of .limit(), so page through.
// orderCols must form a unique key so pages neither overlap nor skip rows.
const fetchAllRows = async (table, columns, orderCols, applyFilters = q => q) => {
  const PAGE = 1000;
  const all = [];
  for (let from = 0; ; from += PAGE) {
    let q = applyFilters(supabase.from(table).select(columns));
    orderCols.forEach(c => { q = q.order(c); });
    const { data, error } = await q.range(from, from + PAGE - 1);
    if (error) throw error;
    all.push(...(data || []));
    if (!data || data.length < PAGE) break;
  }
  return { data: all };
};

const fetchAllTrialResults = (trialIds, columns) =>
  fetchAllRows('trial_results', columns, ['trial_id', 'student_id', 'activity_name'], q => q.in('trial_id', trialIds));

// ==========================================
// ATHLETE SELECTION — the single source of truth for who competes in each event.
// Used by the Athletes List (screen + print) and the sports day entry roster so they always agree.
// ==========================================

// "U10 100m - Boys" → "100m", so trial results without a session link still match events by name
const stripActName = n => n ? n.replace(/^(u\d+|under\s*\d+)\s+/i, '').replace(/^(boys|girls|male|female|open)\s+/i, '').replace(/\s*-\s*(boys|girls|male|female)\s*$/i, '').trim().toLowerCase() : '';
// Tied results rank alphabetically by surname, then first name
const byName = (a, b) => (a?.last_name || '').localeCompare(b?.last_name || '') || (a?.first_name || '').localeCompare(b?.first_name || '');
// Sports day entry lists are grouped by house so staff can find athletes quickly
const byHouseThenName = (a, b) => (a?.house || '').localeCompare(b?.house || '') || byName(a, b);
// Strips "(Open)" so "U14 (Open)" compares equal to a student's "U14"
const normAg =ag => (ag || '').replace(/\s*\([^)]*\)\s*$/g, '').trim().toLowerCase();
const isRelayEaOf = ea => ea?.activity_type === 'relay' || /relay/i.test(ea?.name || '');
const isTrackEaOf = ea => !isRelayEaOf(ea) && (ea?.activity_type === 'track' || (!ea?.activity_type && ea?.unit === 'seconds'));
const SPRINT_HEAT_GROUP = 3; // runners per house per sprint heat

// Relay teams come from sprint times in the relay's own age/gender sprint event. A result linked to that
// event counts whatever the child's age group, so U13s who run in the U14 (Open) sprint feed its relay.
const isRelaySource = (r, s, relayEa, eventActivities) => {
  if (!s || s.gender?.toLowerCase() !== relayEa.gender?.toLowerCase()) return false;
  const srcEas = (eventActivities || []).filter(e =>
    isTrackEaOf(e) && normAg(e.age_group) === normAg(relayEa.age_group) && e.gender?.toLowerCase() === relayEa.gender?.toLowerCase()
  );
  const sameAge = normAg(s.age_group) === normAg(relayEa.age_group);
  const stripped = stripActName(r.activity_name);
  return srcEas.some(te => r.event_activity_id === te.id || (sameAge && stripped === te.name.toLowerCase()));
};

// Ranks each event's trial results per house. Sprints: every runner gets a heat (3 per house per heat,
// heat 1 = championship). Other events: top participants_per_house are selected, the next is reserve.
// Returns { [eventActivityId]: [{ student_id, student, result_value, selected, houseRank, heat }] }.
const computeSelections = (eventActivities, students, results, targets = eventActivities) => {
  const studentMap = {};
  (students || []).forEach(s => { studentMap[s.id] = s; });
  const out = {};
  (targets || []).forEach(ea => {
    const isRelay = isRelayEaOf(ea);
    const isTrack = isTrackEaOf(ea);
    const higherIsBetter = (isRelay || ea.activity_type === 'track' || ea.activity_type === 'long_distance') ? false : ea.higher_is_better !== false;
    const val = r => parseFloat(r.result_value) || 0;
    const best = {};
    (results || []).forEach(r => {
      const s = studentMap[r.student_id];
      if (!s || val(r) <= 0) return; // a 0/blank must never displace a valid result
      const matches = isRelay
        ? isRelaySource(r, s, ea, eventActivities)
        : r.event_activity_id === ea.id || (stripActName(r.activity_name) === ea.name.toLowerCase() && normAg(s.age_group) === normAg(ea.age_group) && s.gender?.toLowerCase() === ea.gender?.toLowerCase());
      if (!matches) return;
      const ex = best[r.student_id];
      if (!ex || (higherIsBetter ? val(r) > val(ex) : val(r) < val(ex))) best[r.student_id] = { ...r, student: s };
    });
    const ranked = Object.values(best).sort((a, b) => (higherIsBetter ? val(b) - val(a) : val(a) - val(b)) || byName(a.student, b.student));
    const limit = isRelay ? (ea.participants_per_house || 4) : (ea.participants_per_house || null);
    const houseCounts = {};
    out[ea.id] = ranked.map(r => {
      const house = r.student.house || 'Unknown';
      houseCounts[house] = (houseCounts[house] || 0) + 1;
      const houseRank = houseCounts[house];
      if (isTrack) {
        const heat = Math.ceil(houseRank / SPRINT_HEAT_GROUP);
        return { ...r, selected: heat === 1, houseRank, heat };
      }
      return { ...r, selected: limit ? houseRank <= limit : true, houseRank: limit ? houseRank : null, heat: null };
    });
  });
  return out;
};

// High jump marks per height, e.g. { '1.00': 'o', '1.05': 'xo', '1.10': 'xxx' } ('-' = passed).
// Count-back: best cleared height, then fewest failures at that height, then fewest failures overall.
// Three failures in a row (across heights) eliminates the athlete.
const hjStats = (marks) => {
  const heights = Object.keys(marks || {}).sort((a, b) => parseFloat(a) - parseFloat(b));
  let best = null, failsAtBest = 0, totalFails = 0, seq = '';
  heights.forEach(h => {
    const m = marks[h] || '';
    if (m === '-') return;
    const fails = (m.match(/x/g) || []).length;
    totalFails += fails;
    seq += m;
    if (m.endsWith('o')) { best = parseFloat(h); failsAtBest = fails; }
  });
  return { best, failsAtBest, totalFails, out: seq.endsWith('xxx') };
};
const hjCompare = (a, b) => ((b.best ?? -1) - (a.best ?? -1)) || (a.failsAtBest - b.failsAtBest) || (a.totalFails - b.totalFails);

// Loads everything computeSelections needs for a school — trial results are linked to events via their sessions
const loadSelectionData = async (schoolId, studentColumns = 'id, first_name, last_name, class, age_group, gender, house') => {
  const [{ data: evData }, { data: trialData }] = await Promise.all([
    supabase.from('events').select('id').eq('school_id', schoolId),
    supabase.from('trials').select('id').eq('school_id', schoolId),
  ]);
  const eventIds = (evData || []).map(e => e.id);
  const trialIds = (trialData || []).map(t => t.id);
  const [{ data: eaData, error: eaErr }, { data: stuData }, { data: resData }, { data: sesData, error: sesErr }] = await Promise.all([
    eventIds.length
      ? supabase.from('event_activities').select('id, name, age_group, gender, participants_per_house, higher_is_better, unit, activity_type').in('event_id', eventIds).order('name')
      : Promise.resolve({ data: [] }),
    fetchAllRows('students', studentColumns, ['id'], q => q.eq('school_id', schoolId)),
    trialIds.length
      ? fetchAllTrialResults(trialIds, 'student_id, activity_name, result_value, unit, trial_id')
      : Promise.resolve({ data: [] }),
    trialIds.length
      ? fetchAllRows('trial_activity_sessions', 'trial_id, activity_name, event_activity_id', ['trial_id', 'activity_name'], q => q.in('trial_id', trialIds).not('event_activity_id', 'is', null))
      : Promise.resolve({ data: [] }),
  ]);
  if (eaErr) throw eaErr;
  if (sesErr) throw sesErr;
  const sesMap = {};
  (sesData || []).forEach(s => { sesMap[`${s.trial_id}|${s.activity_name}`] = s.event_activity_id; });
  return {
    eventActivities: eaData || [],
    students: stuData || [],
    results: (resData || []).map(r => ({ ...r, event_activity_id: sesMap[`${r.trial_id}|${r.activity_name}`] || null })),
  };
};

import {
  Trophy,
  Users,
  ClipboardList,
  LogOut,
  Activity,
  Settings,
  Smartphone,
  UploadCloud,
  FileSpreadsheet,
  AlertCircle,
  CheckCircle2,
  ArrowLeft,
  Plus,
  Calendar,
  Trash2,
  Key,
  Save,
  Radio,
  Clock,
  Loader2,
  Edit,
  ChevronDown,
  ChevronUp,
  Filter,
  Search,
  UserMinus,
  UserPlus,
  Medal,
  Award,
  Printer,
  Palette,
  X,
  Menu,
  Building2,
  Shield,
  Moon,
  Sun,
  Timer,
  ChevronLeft,
  ChevronRight,
  Lock,
  Unlock,
  FlagOff,
  Hash,
  Download,
  AlertTriangle,
  Link,
} from 'lucide-react';

// ==========================================
// 0. ERROR BOUNDARY
// ==========================================

export class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }
  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }
  componentDidCatch(error, info) {
    console.error('SportsDay Pro error boundary caught:', error, info);
  }
  render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <div className="min-h-screen bg-gradient-to-br from-sky-100 via-blue-50 to-indigo-100 flex items-center justify-center p-6">
        <div className="bg-white rounded-2xl shadow-lg border border-slate-200 p-8 max-w-md w-full text-center">
          <div className="w-14 h-14 bg-red-100 rounded-full flex items-center justify-center mx-auto mb-4">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#ef4444" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
            </svg>
          </div>
          <h2 className="text-xl font-bold text-slate-900 mb-2">Something went wrong</h2>
          <p className="text-slate-500 text-sm mb-6">
            {this.props.context
              ? `An error occurred in ${this.props.context}. Your data is safe — reload to continue.`
              : 'An unexpected error occurred. Your data is safe — reload to continue.'}
          </p>
          {this.state.error?.message && (
            <p className="text-xs text-slate-400 bg-slate-50 rounded-lg px-3 py-2 mb-5 font-mono text-left break-all">
              {this.state.error.message}
            </p>
          )}
          <div className="flex gap-3 justify-center">
            <button
              onClick={() => this.setState({ hasError: false, error: null })}
              className="px-4 py-2 rounded-lg border border-slate-200 text-slate-600 text-sm font-medium hover:bg-slate-50 transition-colors">
              Try again
            </button>
            <button
              onClick={() => window.location.reload()}
              className="px-4 py-2 rounded-lg bg-sky-500 text-white text-sm font-semibold hover:bg-sky-600 transition-colors">
              Reload app
            </button>
          </div>
        </div>
      </div>
    );
  }
}

// ==========================================
// 1. CONSTANTS & GLOBALS
// ==========================================

// FIX: Single source of truth for the points system
const POINTS_MAP = [7, 5, 4, 3, 2, 1];
const RECORD_BONUS_POINTS = 2;

const TAILWIND_COLORS = [
  { label: 'Red',           class: 'bg-red-500'     },
  { label: 'Blue',          class: 'bg-blue-500'    },
  { label: 'Green',         class: 'bg-emerald-500' },
  { label: 'Yellow',        class: 'bg-amber-400'   },
  { label: 'Purple',        class: 'bg-purple-500'  },
  { label: 'Orange',        class: 'bg-orange-500'  },
  { label: 'Pink',          class: 'bg-pink-500'    },
  { label: 'Teal',          class: 'bg-teal-500'    },
  { label: 'Indigo',        class: 'bg-indigo-500'  },
  { label: 'Slate (Default)', class: 'bg-slate-400' },
];

// FIX: Tailwind class → real CSS hex value.
// Tailwind class strings like "bg-red-500" cannot be used as inline CSS values.
// This map lets us use getHouseColorHex() wherever an actual color value is needed.
const TAILWIND_TO_HEX = {
  'bg-red-500':     '#ef4444',
  'bg-blue-500':    '#3b82f6',
  'bg-emerald-500': '#10b981',
  'bg-amber-400':   '#fbbf24',
  'bg-purple-500':  '#a855f7',
  'bg-orange-500':  '#f97316',
  'bg-pink-500':    '#ec4899',
  'bg-teal-500':    '#14b8a6',
  'bg-indigo-500':  '#6366f1',
  'bg-slate-400':   '#94a3b8',
  'bg-cyan-500':    '#06b6d4',
  'bg-rose-500':    '#f43f5e',
  'bg-fuchsia-500': '#d946ef',
  'bg-violet-500':  '#8b5cf6',
  'bg-sky-500':     '#0ea5e9',
  'bg-lime-500':    '#84cc16',
};

const getHouseColorHex = (twClass) => TAILWIND_TO_HEX[twClass] || '#94a3b8';

const getHouseColor = (houseName, customMappings = {}) => {
  if (!houseName || houseName === 'Unassigned') return 'bg-slate-400';
  if (customMappings && customMappings[houseName]) return customMappings[houseName];
  const lower = houseName.toLowerCase();
  if (lower.includes('red'))    return 'bg-red-500';
  if (lower.includes('blue'))   return 'bg-blue-500';
  if (lower.includes('green'))  return 'bg-emerald-500';
  if (lower.includes('yellow')) return 'bg-amber-400';
  if (lower.includes('purple')) return 'bg-purple-500';
  let hash = 0;
  for (let i = 0; i < houseName.length; i++) {
    hash = houseName.charCodeAt(i) + ((hash << 5) - hash);
  }
  const fallbacks = [
    'bg-pink-500','bg-indigo-500','bg-teal-500','bg-cyan-500',
    'bg-rose-500','bg-fuchsia-500','bg-violet-500','bg-sky-500',
    'bg-lime-500','bg-orange-500',
  ];
  return fallbacks[Math.abs(hash) % fallbacks.length];
};

// ==========================================
// 2. SHARED UTILITY FUNCTIONS
// ==========================================

// FIX: Extract shared standings calculation — was copy-pasted in two places.
// Mutates each result object with `calculated_points` as a side effect so the
// caller can use those values when building the recent-results feed.
const calculateStandings = (results, activities, houseColors) => {
  const housePoints = {};
  const resultsByActivity = {};

  results.forEach(r => {
    if (!resultsByActivity[r.event_activity_id]) resultsByActivity[r.event_activity_id] = [];
    resultsByActivity[r.event_activity_id].push(r);
  });

  Object.keys(resultsByActivity).forEach(actId => {
    const act = activities.find(a => a.id === actId);
    if (!act) return;
    scoreActivityResults(act, resultsByActivity[actId]).forEach(res => {
      const studentData = (Array.isArray(res.students) ? res.students[0] : res.students) || {};
      const house = studentData.house || 'Unassigned';
      if (house !== 'Unassigned') {
        if (!housePoints[house]) housePoints[house] = 0;
        housePoints[house] += res.calculated_points;
      }
    });
  });

  return Object.keys(housePoints)
    .map(house => ({ name: house, points: housePoints[house], color: getHouseColor(house, houseColors) }))
    .sort((a, b) => b.points - a.points);
};

// Points for one event's saved results (act needs activity_type, higher_is_better and name).
// Sorts actResults best first and sets calculated_points on each; used by the standings and by the
// Points column on the staff entry screens, so both always agree. Rules (2026, matching 2025's sheets):
//  • 1st–6th score 7-5-4-3-2-1; 7th and lower score 0. Sprint heats after heat 1 score 1 each.
//  • Relays: one result per house team (its best time), scored 7 / 5 / 3.
//  • Long jump / shot put ties go to the next-best attempt, then the third. High jump ties go to count-back
//    (fails at best height, then total fails); still tied = jump-off (needs_jumpoff).
//  • Athletes still exactly tied share the place: both get its full points, the next is placed after them.
//  • +2 on every result flagged as beating the record from before the event (is_new_record).
const RELAY_POINTS = [7, 5, 3];
const isRelayAct = act => act?.activity_type === 'relay' || /relay/i.test(act?.name || '');
const scoreActivityResults = (act, actResults) => {
  const relay = isRelayAct(act);
  const lowerIsBetter = relay || ['track', 'long_distance', 'relay', 'placing'].includes(act.activity_type) || act.higher_is_better === false;
  const val = r => parseFloat(r.result_value);
  // High jump results carry their attempts, so equal heights are split by count-back
  const hj = new Map(actResults.filter(r => r.attempts_json?.heights).map(r => [r, hjStats(r.attempts_json.heights)]));
  // Long jump / shot put results carry every attempt, so equal bests are split by the next-best attempt
  const atts = new Map(actResults.filter(r => Array.isArray(r.attempts_json?.attempts))
    .map(r => [r, r.attempts_json.attempts.map(Number).filter(v => isFinite(v) && v > 0).sort((x, y) => y - x)]));
  const byAttempts = (a, b) => {
    const x = atts.get(a), y = atts.get(b);
    for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (y[i] ?? -1) - (x[i] ?? -1); if (d) return d; }
    return 0;
  };
  // 0 = a genuine tie
  const perf = (a, b) => (lowerIsBetter ? val(a) - val(b) : val(b) - val(a))
    || (hj.has(a) && hj.has(b) ? hjCompare(hj.get(a), hj.get(b)) : 0)
    || (!lowerIsBetter && atts.has(a) && atts.has(b) ? byAttempts(a, b) : 0);
  // Display order inside a tie: surname, first name, then id so the order never varies
  const st = r => (Array.isArray(r.students) ? r.students[0] : r.students) || {};
  const nameKey = r => `${(st(r).last_name || '').trim().toLowerCase()}|${(st(r).first_name || '').trim().toLowerCase()}`;
  actResults.sort((a, b) => perf(a, b) || nameKey(a).localeCompare(nameKey(b)) || String(a.student_id).localeCompare(String(b.student_id)));

  // Relays: the first (best) row of each house is the team; teammates carry the team's points for display only
  const teamOf = r => (st(r).house || r.student_id);
  const leaders = [];
  const leaderOf = new Map();
  actResults.forEach(r => {
    if (!relay) { leaders.push(r); return; }
    const t = teamOf(r);
    if (!leaderOf.has(t)) { leaderOf.set(t, r); leaders.push(r); }
  });
  const table = relay ? RELAY_POINTS : POINTS_MAP;

  let place = 0;              // championship places used so far
  let prev = null;            // previous championship entry, for ties
  leaders.forEach(res => {
    const laterHeat = !relay && act.activity_type === 'track' && res.heat > 1;
    res.needs_jumpoff = false;
    let pts;
    // No mark (high jump with no height cleared, or a 0 typed in): no place and no points
    if (!(val(res) > 0)) { res.place = null; res.calculated_points = 0; res.team_points = 0; return; }
    if (laterHeat) pts = 1;
    else {
      const tied = prev && perf(prev, res) === 0;
      res.place = tied ? prev.place : place + 1;
      pts = table[res.place - 1] ?? 0;
      place++;
      prev = res;
    }
    const record = relay ? actResults.some(r => teamOf(r) === teamOf(res) && r.is_new_record) : res.is_new_record;
    if (record) pts += RECORD_BONUS_POINTS;
    res.calculated_points = pts;
    res.team_points = pts;
  });
  if (relay) actResults.forEach(r => { const l = leaderOf.get(teamOf(r)); if (l !== r) { r.calculated_points = 0; r.team_points = l.team_points; r.place = l.place; } });
  // High jump: a tie in the points only needs a jump-off once every athlete in it is out (three fails).
  // While any of them is still jumping the competition hasn't finished, so nothing is flagged.
  const hjGroups = new Map();
  leaders.forEach(r => { if (hj.has(r) && r.place && (table[r.place - 1] ?? 0) > 0) { const g = hjGroups.get(r.place) || []; g.push(r); hjGroups.set(r.place, g); } });
  hjGroups.forEach(g => { if (g.length > 1 && g.every(r => hj.get(r).out)) g.forEach(r => { r.needs_jumpoff = true; }); });
  return actResults;
};

// Aggressive string normaliser for record matching
const normalizeString = (str) => {
  if (!str) return '';
  return str.toString().toLowerCase().replace(/[^a-z0-9]/g, '');
};

const parseCSVRow = (str, separator = ',') => {
  const result = [];
  let insideQuotes = false;
  let value = '';
  for (let i = 0; i < str.length; i++) {
    const char = str[i];
    if (char === '"' && (i === 0 || str[i - 1] !== '\\')) {
      insideQuotes = !insideQuotes;
    } else if (char === separator && !insideQuotes) {
      result.push(value.trim().replace(/^"|"$/g, ''));
      value = '';
    } else {
      value += char;
    }
  }
  result.push(value.trim().replace(/^"|"$/g, ''));
  return result;
};

const validateStudent = (row) => {
  const errors = [];
  if (!row.firstName || row.firstName.trim().length < 1) errors.push('First name is required');
  if (!row.lastName  || row.lastName.trim().length  < 1) errors.push('Last name is required');
  if (!row.ageGroup  || row.ageGroup.trim().length   < 2) errors.push('Age group required (e.g., U14)');
  if (!row.gender    || !['Boys','Girls','Mixed'].includes(row.gender))
    errors.push(`Gender could not be parsed. Found: ${row.gender}`);
  if (errors.length > 0) return { success: false, errors: errors.join(', ') };
  return {
    success: true,
    data: {
      ...row,
      class: row.class ? row.class.trim() : 'Unassigned',
      house: row.house ? row.house.trim() : 'Unassigned',
    },
  };
};

// ==========================================
// 3. SHARED UI COMPONENTS
// ==========================================

const fadeSlideUp = {
  initial:   { opacity: 0, y: 16 },
  animate:   { opacity: 1, y: 0, transition: { duration: 0.28, ease: 'easeOut' } },
  exit:      { opacity: 0, y: -8, transition: { duration: 0.18, ease: 'easeIn' } },
};

const staggerContainer = {
  animate: { transition: { staggerChildren: 0.07 } },
};

const staggerItem = {
  initial: { opacity: 0, y: 20, scale: 0.97 },
  animate: { opacity: 1, y: 0,  scale: 1,    transition: { duration: 0.25, ease: 'easeOut' } },
};

const PageTransition = ({ children, keyProp }) => (
  <AnimatePresence mode="wait">
    <motion.div key={keyProp} {...fadeSlideUp} className="h-full">
      {children}
    </motion.div>
  </AnimatePresence>
);

const Card = ({ children, className = '' }) => (
  <div className={`bg-white/60 dark:bg-slate-800/80 backdrop-blur-md rounded-2xl shadow-sm hover:shadow-md border border-white/80 dark:border-slate-700/60 p-6 transition-shadow duration-200 ${className}`}>
    {children}
  </div>
);

const SortableHeader = ({ label, sortKey, sortConfig, onSort, className = '' }) => (
  <th onClick={() => onSort(sortKey)} className={`px-4 py-3 font-semibold cursor-pointer hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors select-none group ${className}`}>
    <div className="flex items-center gap-1">{label}
      <div className="flex flex-col text-slate-300 group-hover:text-slate-500">
        <ChevronUp size={10} className={sortConfig?.key === sortKey && sortConfig?.direction === 'asc' ? 'text-sky-500' : ''}/>
        <ChevronDown size={10} className={sortConfig?.key === sortKey && sortConfig?.direction === 'desc' ? 'text-sky-500' : ''}/>
      </div>
    </div>
  </th>
);

const Button = ({ children, onClick, variant = 'primary', className = '', type = 'button', disabled = false, title = '' }) => {
  const base = 'px-4 py-2.5 rounded-xl font-semibold transition-all duration-150 flex items-center justify-center gap-2 w-full sm:w-auto disabled:opacity-50 disabled:cursor-not-allowed text-sm';
  const variants = {
    primary:   'bg-sky-500 hover:bg-sky-600 active:bg-sky-700 text-white shadow-sm hover:shadow-md',
    secondary: 'bg-slate-100 hover:bg-slate-200 text-slate-700 dark:bg-slate-700 dark:hover:bg-slate-600 dark:text-slate-200',
    danger:    'bg-red-50 hover:bg-red-100 text-red-600 border border-red-100 dark:bg-red-900/30 dark:hover:bg-red-900/50 dark:text-red-400 dark:border-red-800',
    success:   'bg-sky-500 hover:bg-sky-600 active:bg-sky-700 text-white shadow-sm hover:shadow-md',
    outline:   'border border-slate-200 hover:border-sky-300 hover:text-sky-600 text-slate-600 bg-white dark:bg-slate-800 dark:border-slate-600 dark:text-slate-300 dark:hover:border-sky-500 dark:hover:text-sky-400',
    ghost:     'text-slate-500 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-100 dark:hover:bg-slate-700',
  };
  return (
    <button type={type} onClick={onClick} disabled={disabled} title={title}
      className={`${base} ${variants[variant]} ${className}`}>
      {children}
    </button>
  );
};

const Badge = ({ children, color = 'slate' }) => {
  const colors = {
    slate:   'bg-slate-100 text-slate-600 dark:bg-slate-700 dark:text-slate-300',
    blue:    'bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300',
    sky:     'bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300',
    emerald: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300',
    amber:   'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300',
    red:     'bg-red-100 text-red-600 dark:bg-red-900/40 dark:text-red-300',
    purple:  'bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300',
  };
  return (
    <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold ${colors[color] || colors.slate}`}>
      {children}
    </span>
  );
};

const StatCard = ({ icon: Icon, label, value, color = 'sky' }) => {
  const colors = {
    sky:     'bg-sky-50 text-sky-500 dark:bg-sky-900/30 dark:text-sky-400',
    amber:   'bg-amber-50 text-amber-500 dark:bg-amber-900/30 dark:text-amber-400',
    emerald: 'bg-emerald-50 text-emerald-500 dark:bg-emerald-900/30 dark:text-emerald-400',
    purple:  'bg-purple-50 text-purple-500 dark:bg-purple-900/30 dark:text-purple-400',
    blue:    'bg-sky-50 text-sky-500 dark:bg-sky-900/30 dark:text-sky-400',
  };
  return (
    <motion.div variants={staggerItem}
      className="bg-white/60 dark:bg-slate-800/80 backdrop-blur-md rounded-2xl border border-white/80 dark:border-slate-700/60 p-5 shadow-sm hover:shadow-lg transition-all duration-200 group">
      <div className={`inline-flex p-2.5 rounded-xl mb-3 shadow-sm group-hover:scale-110 transition-transform duration-200 ${colors[color] || colors.sky}`}><Icon size={20}/></div>
      <p className="text-3xl font-black text-slate-800 dark:text-white">{value}</p>
      <p className="text-sm text-slate-500 dark:text-slate-400 font-medium mt-0.5">{label}</p>
    </motion.div>
  );
};

const PageHeader = ({ title, subtitle, onBack, actions }) => (
  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6 pb-5 border-b border-slate-100 dark:border-slate-700">
    <div className="flex items-center gap-3">
      {onBack && (
        <button onClick={onBack} className="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 transition-colors">
          <ArrowLeft size={20}/>
        </button>
      )}
      <div>
        <h2 className="text-xl font-bold text-slate-900 dark:text-white">{title}</h2>
        {subtitle && <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">{subtitle}</p>}
      </div>
    </div>
    {actions && <div className="flex items-center gap-2 flex-wrap">{actions}</div>}
  </div>
);

// --- FLAGS MODULE (organiser command centre) ---
const FlagsModule = ({ user, showToast, onCountChange }) => {
  const [flags, setFlags]       = useState([]);
  const [loading, setLoading]   = useState(true);
  const [tab, setTab]           = useState('open');

  const fetchFlags = useCallback(async () => {
    setLoading(true);
    const { data, error } = await supabase
      .from('event_flags')
      .select(`
        id, flag_type, message, status, created_at,
        event_activities ( name, age_group, gender ),
        users ( first_name, last_name )
      `)
      .eq('school_id', user.school_id)
      .order('created_at', { ascending: false });
    setLoading(false);
    if (error) { showToast('Failed to load flags', 'error'); return; }
    const rows = data || [];
    setFlags(rows);
    if (onCountChange) onCountChange(rows.filter(f => f.status === 'open').length);
  }, [user.school_id, showToast, onCountChange]);

  useEffect(() => { fetchFlags(); }, [fetchFlags]);

  const handleResolve = async (id) => {
    const { error } = await supabase.from('event_flags').update({ status: 'resolved' }).eq('id', id).eq('school_id', user.school_id);
    if (error) { showToast('Failed to resolve flag', 'error'); return; }
    showToast('Flag marked as resolved');
    setFlags(prev => {
      const next = prev.map(f => f.id === id ? { ...f, status: 'resolved' } : f);
      if (onCountChange) onCountChange(next.filter(f => f.status === 'open').length);
      return next;
    });
  };

  const handleReopen = async (id) => {
    const { error } = await supabase.from('event_flags').update({ status: 'open' }).eq('id', id).eq('school_id', user.school_id);
    if (error) { showToast('Failed to reopen flag', 'error'); return; }
    showToast('Flag reopened');
    setFlags(prev => {
      const next = prev.map(f => f.id === id ? { ...f, status: 'open' } : f);
      if (onCountChange) onCountChange(next.filter(f => f.status === 'open').length);
      return next;
    });
  };

  const visible = flags.filter(f => f.status === tab);
  const openCount = flags.filter(f => f.status === 'open').length;

  const typeColor = { injury: 'red', equipment: 'amber', delay: 'blue', issue: 'slate' };
  const typeBg    = { injury: 'bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300',
                      equipment: 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300',
                      delay: 'bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300',
                      issue: 'bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300' };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-700 pb-4">
        <div>
          <h2 className="text-xl font-bold text-slate-900 dark:text-white">Staff Flags</h2>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">Issues reported by staff during the event.</p>
        </div>
        <button onClick={fetchFlags} className="p-2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors">
          <Loader2 size={18} className={loading ? 'animate-spin' : ''}/>
        </button>
      </div>

      {/* Tabs */}
      <div className="flex gap-1 bg-slate-100 dark:bg-slate-800 p-1 rounded-xl w-fit">
        <button onClick={() => setTab('open')}
          className={`px-4 py-2 text-sm font-semibold rounded-lg transition-colors flex items-center gap-2 ${tab === 'open' ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-sm' : 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'}`}>
          Open
          {openCount > 0 && <span className="bg-red-500 text-white text-xs font-bold px-1.5 py-0.5 rounded-full leading-none">{openCount}</span>}
        </button>
        <button onClick={() => setTab('resolved')}
          className={`px-4 py-2 text-sm font-semibold rounded-lg transition-colors ${tab === 'resolved' ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-sm' : 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'}`}>
          Resolved
        </button>
      </div>

      {loading ? (
        <div className="flex justify-center py-16"><Loader2 className="animate-spin text-slate-300" size={32}/></div>
      ) : visible.length === 0 ? (
        <Card className="text-center py-14">
          <CheckCircle2 size={40} className="mx-auto text-slate-200 dark:text-slate-600 mb-3"/>
          <p className="font-semibold text-slate-500 dark:text-slate-400">
            {tab === 'open' ? 'No open flags — all clear!' : 'No resolved flags yet.'}
          </p>
        </Card>
      ) : (
        <div className="space-y-3">
          {visible.map(flag => (
            <div key={flag.id} className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl p-4 flex gap-4">
              <div className="flex-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2 mb-2">
                  <span className={`text-xs font-bold px-2 py-0.5 rounded-full capitalize ${typeBg[flag.flag_type] || typeBg.issue}`}>
                    {flag.flag_type}
                  </span>
                  <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                    {flag.event_activities?.name} · {flag.event_activities?.age_group} {flag.event_activities?.gender}
                  </span>
                </div>
                <p className="text-sm text-slate-800 dark:text-slate-200 leading-relaxed">{flag.message}</p>
                <p className="text-xs text-slate-400 dark:text-slate-500 mt-2">
                  Reported by {flag.users?.first_name} {flag.users?.last_name} · {new Date(flag.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </p>
              </div>
              <div className="flex-shrink-0">
                {flag.status === 'open' ? (
                  <button onClick={() => handleResolve(flag.id)}
                    className="px-3 py-1.5 text-xs font-semibold bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300 rounded-lg hover:bg-emerald-200 dark:hover:bg-emerald-900/50 transition-colors whitespace-nowrap">
                    Mark Resolved
                  </button>
                ) : (
                  <button onClick={() => handleReopen(flag.id)}
                    className="px-3 py-1.5 text-xs font-semibold bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-600 transition-colors whitespace-nowrap">
                    Reopen
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

const ChangePasswordModal = ({ onClose, showToast }) => {
  const [newPw, setNewPw]       = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [saving, setSaving]     = useState(false);

  const handleSave = async () => {
    if (newPw.length < 6) { showToast('Password must be at least 6 characters', 'error'); return; }
    if (newPw !== confirmPw) { showToast('Passwords do not match', 'error'); return; }
    setSaving(true);
    const { error } = await supabase.auth.updateUser({ password: newPw });
    setSaving(false);
    if (error) { showToast(error.message || 'Failed to update password', 'error'); return; }
    showToast('Password updated successfully');
    onClose();
  };

  return (
    <div className="fixed inset-0 bg-slate-900/70 backdrop-blur-sm flex items-center justify-center z-50 p-4">
      <div className="bg-white dark:bg-slate-800 rounded-2xl shadow-2xl max-w-sm w-full border border-slate-200 dark:border-slate-700">
        <div className="p-6">
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-sky-100 dark:bg-sky-900/30 rounded-xl"><Key size={18} className="text-sky-600 dark:text-sky-400"/></div>
              <h3 className="text-lg font-bold text-slate-900 dark:text-white">Change Password</h3>
            </div>
            <button onClick={onClose} className="p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"><X size={18}/></button>
          </div>
          <div className="space-y-3">
            <div>
              <label className="block text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider mb-1.5">New Password</label>
              <input type="password" value={newPw} onChange={e => setNewPw(e.target.value)} placeholder="Min. 6 characters"
                className="w-full px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-lg bg-white dark:bg-slate-700 text-slate-900 dark:text-white outline-none focus:ring-2 focus:ring-sky-500 text-sm"/>
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider mb-1.5">Confirm Password</label>
              <input type="password" value={confirmPw} onChange={e => setConfirmPw(e.target.value)} placeholder="Repeat new password"
                className="w-full px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-lg bg-white dark:bg-slate-700 text-slate-900 dark:text-white outline-none focus:ring-2 focus:ring-sky-500 text-sm"/>
            </div>
          </div>
        </div>
        <div className="px-6 pb-6 flex gap-3 justify-end">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button onClick={handleSave} disabled={saving}>{saving ? 'Saving…' : 'Save Password'}</Button>
        </div>
      </div>
    </div>
  );
};

const ConfirmModal = ({ isOpen, title, message, confirmText = 'Confirm', onConfirm, onCancel }) => {
  if (!isOpen) return null;
  return (
    <div className="fixed inset-0 bg-slate-900/70 backdrop-blur-sm flex items-center justify-center z-50 p-4">
      <div className="bg-white dark:bg-slate-800 rounded-2xl shadow-2xl max-w-md w-full overflow-hidden border border-slate-200 dark:border-slate-700">
        <div className="p-6">
          <div className="flex items-center gap-3 mb-3">
            <div className="p-2 bg-red-100 dark:bg-red-900/30 rounded-xl"><AlertCircle size={20} className="text-red-600 dark:text-red-400"/></div>
            <h3 className="text-lg font-bold text-slate-900 dark:text-white">{title}</h3>
          </div>
          <p className="text-slate-500 dark:text-slate-400 leading-relaxed whitespace-pre-wrap text-sm">{message}</p>
        </div>
        <div className="px-6 pb-6 flex gap-3 justify-end">
          <Button variant="secondary" onClick={onCancel}>Cancel</Button>
          <Button variant="danger" onClick={onConfirm}>{confirmText}</Button>
        </div>
      </div>
    </div>
  );
};

const Toast = ({ toast }) => {
  if (!toast) return null;
  return (
    <div className="fixed bottom-6 right-6 z-50 hide-on-print">
      <div className={`flex items-center gap-3 px-5 py-4 rounded-2xl shadow-xl text-white font-semibold text-sm ${toast.type === 'error' ? 'bg-red-600' : toast.type === 'warning' ? 'bg-amber-500' : 'bg-sky-600'}`}>
        {toast.type === 'error' ? <AlertCircle size={18}/> : toast.type === 'warning' ? <AlertCircle size={18}/> : <CheckCircle2 size={18}/>}
        {toast.msg}
      </div>
    </div>
  );
};

// ==========================================
// 4. DATA IMPORT MODULE
// ==========================================

const DataImportModule = ({ onBack, user, showToast }) => {
  const [isDragging, setIsDragging]           = useState(false);
  const [parsedData, setParsedData]           = useState([]);
  const [validationErrors, setValidationErrors] = useState([]);
  const [fileName, setFileName]               = useState('');
  const [isSaving, setIsSaving]               = useState(false);
  const [modalConfig, setModalConfig]         = useState({ isOpen: false });

  const processFile = (file) => {
    setFileName(file.name);
    const reader = new FileReader();
    reader.onload = (e) => {
      const text  = e.target.result;
      const lines = text.split(/\r\n|\n/).filter(l => l.trim() !== '');
      if (lines.length < 2) { showToast('File appears empty.', 'error'); return; }

      const sep = lines[0].includes(';') ? ';' : lines[0].includes('\t') ? '\t' : ',';
      const rawHeaders = parseCSVRow(lines[0], sep);
      const mappedHeaders = rawHeaders.map(h => {
        const n = h.toLowerCase().trim().replace(/[^a-z0-9]/g, '');
        if (['firstname','first','name','givenname'].includes(n))         return 'firstName';
        if (['lastname','last','surname','familyname'].includes(n))       return 'lastName';
        if (['agegroup','age','group','division','u'].includes(n))        return 'ageGroup';
        if (['class','grade','form','room','homeroom'].includes(n))       return 'class';
        if (['house','team','color','colour'].includes(n))                return 'house';
        if (['gender','sex','mf','boygirl'].includes(n))                  return 'gender';
        return h;
      });

      if (!mappedHeaders.includes('gender')) {
        showToast(`CRITICAL: Missing 'Gender' column. Found: ${rawHeaders.join(', ')}`, 'error');
        setFileName('');
        return;
      }

      const validRows = [], invalidRows = [];
      for (let i = 1; i < lines.length; i++) {
        const values = parseCSVRow(lines[i], sep);
        const rowObj = {};
        mappedHeaders.forEach((h, idx) => { rowObj[h] = values[idx] || ''; });

        let age = (rowObj.ageGroup || '').toString().trim().toUpperCase().replace(/[\s/\\-]/g, '');
        if (/^\d+$/.test(age)) age = `U${age}`;
        rowObj.ageGroup = age;

        if (rowObj.gender) {
          const g = rowObj.gender.trim().toLowerCase();
          if (['boy','boys','m','male'].includes(g))     rowObj.gender = 'Boys';
          else if (['girl','girls','f','female'].includes(g)) rowObj.gender = 'Girls';
          else rowObj.gender = 'Mixed';
        }

        const v = validateStudent(rowObj);
        if (v.success) validRows.push(v.data);
        else           invalidRows.push({ rowNumber: i + 1, errors: v.errors });
      }
      setParsedData(validRows);
      setValidationErrors(invalidRows);
    };
    reader.onerror = () => showToast('Failed to read the file. Please ensure it is a valid CSV.', 'error');
    reader.readAsText(file);
  };

  const processPDFFile = async (file) => {
    setFileName(file.name);
    try {
      const arrayBuffer = await file.arrayBuffer();
      const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
      let fullText = '';
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        fullText += content.items.map(it => it.str).join(' ') + '\n';
      }

      // Derive class from filename ("6.2.pdf" → "6.2") or PDF header
      let derivedClass = file.name.replace(/\.pdf$/i, '');
      const headerMatch = fullText.match(/Grade\s+(\d+)\s+(\d+)/i);
      if (headerMatch) derivedClass = `${headerMatch[1]}.${headerMatch[2]}`;

      // Match student rows: number, SURNAME(S), First Name, YYYY-MM-DD, U/XX, M/F, House
      const rowRegex = /\b\d+\s+([A-Z][A-Z\-\s]+?)\s+([A-Z][a-z][\w\-\s]*?)\s+(\d{4}-\d{2}-\d{2})\s+(U\/?\d+)\s+([MF])\s+([A-Za-z]+)/g;
      const validRows = [], invalidRows = [];
      let match;
      let rowNum = 0;
      while ((match = rowRegex.exec(fullText)) !== null) {
        rowNum++;
        const [, rawSurname, rawFirst, , rawAge, rawGender, rawHouse] = match;
        const lastName  = rawSurname.trim().replace(/\s+/g, '-');
        const firstName = rawFirst.trim();
        let ageGroup = rawAge.toUpperCase().replace(/[\/\s\-]/g, '');
        if (/^\d+$/.test(ageGroup)) ageGroup = `U${ageGroup}`;
        const gender = rawGender === 'M' ? 'Boys' : 'Girls';
        const house  = rawHouse.trim();
        const rowObj = { firstName, lastName, ageGroup, gender, house, class: derivedClass };
        const v = validateStudent(rowObj);
        if (v.success) validRows.push(v.data);
        else invalidRows.push({ rowNumber: rowNum, errors: v.errors });
      }
      if (validRows.length === 0) { showToast('No students found in PDF. Please check the format.', 'error'); setFileName(''); return; }
      setParsedData(validRows);
      setValidationErrors(invalidRows);
    } catch (err) {
      showToast('Failed to read PDF: ' + err.message, 'error');
      setFileName('');
    }
  };

  const handleFilesSelected = async (files) => {
    if (!files || files.length === 0) return;
    const fileList = Array.from(files);
    const invalid = fileList.find(f => !f.name.endsWith('.pdf') && !f.name.endsWith('.csv') && f.type !== 'text/csv');
    if (invalid) { showToast('Only .csv and .pdf files are supported', 'error'); return; }

    if (fileList.length === 1) {
      const f = fileList[0];
      if (f.name.endsWith('.pdf')) processPDFFile(f);
      else processFile(f);
      return;
    }

    // Multiple files — process all and accumulate
    setFileName(`${fileList.length} files selected`);
    const allValid = [], allInvalid = [];
    for (const f of fileList) {
      await new Promise((resolve) => {
        if (f.name.endsWith('.pdf')) {
          // processPDFFile sets state directly; adapt it inline
          f.arrayBuffer().then(async (buf) => {
            try {
              const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
              let fullText = '';
              for (let i = 1; i <= pdf.numPages; i++) {
                const page = await pdf.getPage(i);
                const content = await page.getTextContent();
                fullText += content.items.map(it => it.str).join(' ') + '\n';
              }
              let derivedClass = f.name.replace(/\.pdf$/i, '');
              const hm = fullText.match(/Grade\s+(\d+)\s+(\d+)/i);
              if (hm) derivedClass = `${hm[1]}.${hm[2]}`;
              const rowRegex = /\b\d+\s+([A-Z][A-Z\-\s]+?)\s+([A-Z][a-z][\w\-\s]*?)\s+(\d{4}-\d{2}-\d{2})\s+(U\/?\d+)\s+([MF])\s+([A-Za-z]+)/g;
              let match, rowNum = allValid.length + allInvalid.length;
              while ((match = rowRegex.exec(fullText)) !== null) {
                rowNum++;
                const [, rawSurname, rawFirst, , rawAge, rawGender, rawHouse] = match;
                const rowObj = { firstName: rawFirst.trim(), lastName: rawSurname.trim().replace(/\s+/g, '-'), ageGroup: rawAge.toUpperCase().replace(/[\/\s\-]/g, ''), gender: rawGender === 'M' ? 'Boys' : 'Girls', house: rawHouse.trim(), class: derivedClass };
                const v = validateStudent(rowObj);
                if (v.success) allValid.push(v.data); else allInvalid.push({ rowNumber: rowNum, errors: v.errors });
              }
            } catch (e) { showToast(`Failed to read ${f.name}: ${e.message}`, 'error'); }
            resolve();
          });
        } else {
          const reader = new FileReader();
          reader.onload = (e) => {
            const text = e.target.result;
            const lines = text.split(/\r\n|\n/).filter(l => l.trim() !== '');
            const sep = lines[0].includes(';') ? ';' : lines[0].includes('\t') ? '\t' : ',';
            const rawHeaders = parseCSVRow(lines[0], sep);
            const mappedHeaders = rawHeaders.map(h => {
              const n = h.toLowerCase().trim().replace(/[^a-z0-9]/g, '');
              if (['firstname','first','name','givenname'].includes(n)) return 'firstName';
              if (['lastname','last','surname','familyname'].includes(n)) return 'lastName';
              if (['agegroup','age','group','division','u'].includes(n)) return 'ageGroup';
              if (['class','grade','form','room','homeroom'].includes(n)) return 'class';
              if (['house','team','color','colour'].includes(n)) return 'house';
              if (['gender','sex','mf','boygirl'].includes(n)) return 'gender';
              return h;
            });
            for (let i = 1; i < lines.length; i++) {
              const values = parseCSVRow(lines[i], sep);
              const rowObj = {};
              mappedHeaders.forEach((h, idx) => { rowObj[h] = values[idx] || ''; });
              let age = (rowObj.ageGroup || '').toString().trim().toUpperCase().replace(/[\s/\\-]/g, '');
              if (/^\d+$/.test(age)) age = `U${age}`;
              rowObj.ageGroup = age;
              if (rowObj.gender) {
                const g = rowObj.gender.trim().toLowerCase();
                if (['boy','boys','m','male'].includes(g)) rowObj.gender = 'Boys';
                else if (['girl','girls','f','female'].includes(g)) rowObj.gender = 'Girls';
                else rowObj.gender = 'Mixed';
              }
              const v = validateStudent(rowObj);
              if (v.success) allValid.push(v.data); else allInvalid.push({ rowNumber: allValid.length + allInvalid.length, errors: v.errors });
            }
            resolve();
          };
          reader.onerror = () => { showToast(`Failed to read ${f.name}`, 'error'); resolve(); };
          reader.readAsText(f);
        }
      });
    }
    if (allValid.length === 0) { showToast('No valid students found across all files', 'error'); setFileName(''); return; }
    setParsedData(allValid);
    setValidationErrors(allInvalid);
  };

  const handleDrop = (e) => {
    e.preventDefault(); setIsDragging(false);
    handleFilesSelected(e.dataTransfer.files);
  };

  const [popiaConsent, setPopiaConsent] = useState(false);

  const handleSaveToDatabase = async () => {
    if (!popiaConsent) { showToast('Please confirm POPIA consent before uploading.', 'error'); return; }
    setIsSaving(true);
    try {
      if (!user?.school_id) throw new Error('Critical Error: No school_id found.');
      const formatted = parsedData.map(s => ({
        school_id:  user.school_id,
        first_name: s.firstName,
        last_name:  s.lastName,
        age_group:  s.ageGroup,
        class:      s.class,
        house:      s.house || 'Unassigned',
        gender:     s.gender,
      }));
      const { error } = await supabase.from('students').upsert(formatted, {
        onConflict:       'school_id,first_name,last_name,class,gender',
        ignoreDuplicates: true,
      });
      if (error) throw error;
      showToast(`Upload complete! ${parsedData.length} records processed.`);
      onBack();
    } catch (err) {
      showToast(err.message || 'Failed to save data.', 'error');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <ConfirmModal
        isOpen={modalConfig.isOpen} title="Reset Data"
        message="Are you sure you want to clear this file and upload a new one?"
        onConfirm={() => { setFileName(''); setParsedData([]); setValidationErrors([]); setModalConfig({ isOpen: false }); }}
        onCancel={() => setModalConfig({ isOpen: false })}
      />
      <div className="flex items-center justify-between border-b border-slate-200 pb-4">
        <div className="flex items-center gap-4">
          <Button onClick={onBack} variant="secondary" className="!px-3 !py-2"><ArrowLeft size={18}/></Button>
          <div>
            <h2 className="text-xl font-bold text-slate-900">Import Class Lists</h2>
            <p className="text-sm text-slate-500">Upload CSV or PDF class lists — select multiple files at once.</p>
          </div>
        </div>
        <button
          onClick={() => {
            const csv = 'First Name,Last Name,Age Group,Gender,House,Class\nJane,Smith,U12,Girls,Eagles,6A\nJohn,Doe,U13,Boys,Lions,7B';
            const blob = new Blob([csv], { type: 'text/csv' });
            const url  = URL.createObjectURL(blob);
            const a    = document.createElement('a');
            a.href = url; a.download = 'student_import_template.csv'; a.click();
            URL.revokeObjectURL(url);
          }}
          className="flex items-center gap-2 px-4 py-2 rounded-xl border border-slate-200 text-sm font-semibold text-slate-600 hover:bg-slate-50 hover:border-sky-300 hover:text-sky-600 transition-colors">
          <FileSpreadsheet size={16}/> Download Template
        </button>
      </div>

      {!fileName && (
        <Card>
          <div
            className={`border-2 border-dashed rounded-xl p-12 text-center transition-colors ${isDragging ? 'border-sky-400 bg-sky-50' : 'border-slate-300 bg-slate-50 hover:bg-slate-100'}`}
            onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={handleDrop}
          >
            <UploadCloud size={48} className="mx-auto text-slate-400 mb-4"/>
            <h3 className="text-lg font-semibold text-slate-700 mb-2">Drag and drop your CSV here</h3>
            <p className="text-slate-500 text-sm mb-4">Required columns: First Name, Last Name, Age Group, <strong>Gender</strong></p>
            <p className="text-xs text-slate-400 mb-6">Not sure of the format? <button onClick={() => {
              const csv = 'First Name,Last Name,Age Group,Gender,House,Class\nJane,Smith,U12,Girls,Eagles,6A\nJohn,Doe,U13,Boys,Lions,7B';
              const blob = new Blob([csv], { type: 'text/csv' });
              const url  = URL.createObjectURL(blob);
              const a    = document.createElement('a');
              a.href = url; a.download = 'student_import_template.csv'; a.click();
              URL.revokeObjectURL(url);
            }} className="text-sky-600 underline font-medium">Download the template</button></p>
            <Button onClick={() => document.getElementById('file-upload').click()} variant="primary">
              <FileSpreadsheet size={18}/> Browse Files
            </Button>
            <input id="file-upload" type="file" accept=".csv,.pdf" multiple className="hidden"
              onChange={(e) => { handleFilesSelected(e.target.files); }} />
          </div>
        </Card>
      )}

      {fileName && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Card className="border-l-4 border-l-emerald-500">
              <div className="flex items-start gap-3">
                <CheckCircle2 className="text-emerald-500 mt-1" size={20}/>
                <div><p className="font-semibold text-slate-900">Valid Records</p><p className="text-2xl font-bold text-emerald-600">{parsedData.length}</p></div>
              </div>
            </Card>
            <Card className={`border-l-4 ${validationErrors.length > 0 ? 'border-l-red-500' : 'border-l-slate-200'}`}>
              <div className="flex items-start gap-3">
                <AlertCircle className={`${validationErrors.length > 0 ? 'text-red-500' : 'text-slate-400'} mt-1`} size={20}/>
                <div><p className="font-semibold text-slate-900">Invalid Records</p><p className={`text-2xl font-bold ${validationErrors.length > 0 ? 'text-red-600' : 'text-slate-400'}`}>{validationErrors.length}</p></div>
              </div>
            </Card>
          </div>

          {validationErrors.length > 0 && (
            <Card className="bg-red-50 border-red-200">
              <h3 className="text-red-800 font-semibold mb-2 flex items-center gap-2"><AlertCircle size={18}/> Fix these errors in your CSV and re-upload:</h3>
              <ul className="text-sm text-red-600 max-h-40 overflow-y-auto space-y-1">
                {validationErrors.map((err, i) => <li key={i}><strong>Row {err.rowNumber}:</strong> {err.errors}</li>)}
              </ul>
              <Button onClick={() => setModalConfig({ isOpen: true })} variant="danger" className="mt-4 w-full">Reset &amp; Upload New File</Button>
            </Card>
          )}

          {parsedData.length > 0 && validationErrors.length === 0 && (
            <Card>
              <div className="flex justify-between items-center mb-4">
                <h3 className="font-semibold text-slate-900">Data Preview (first 5 rows)</h3>
                <Button onClick={handleSaveToDatabase} variant="success" disabled={isSaving || !popiaConsent}>
                  {isSaving ? <><Loader2 className="animate-spin" size={18}/> Saving...</> : 'Save to Database'}
                </Button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm text-left">
                  <thead className="bg-slate-100 text-slate-600">
                    <tr><th className="px-4 py-3">First Name</th><th className="px-4 py-3">Last Name</th><th className="px-4 py-3">Gender</th><th className="px-4 py-3">Class</th><th className="px-4 py-3">Age Group</th><th className="px-4 py-3">House</th></tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {parsedData.slice(0, 5).map((s, i) => (
                      <tr key={i} className="hover:bg-slate-50">
                        <td className="px-4 py-3 font-medium">{s.firstName}</td>
                        <td className="px-4 py-3">{s.lastName}</td>
                        <td className="px-4 py-3">{s.gender}</td>
                        <td className="px-4 py-3">{s.class}</td>
                        <td className="px-4 py-3">{s.ageGroup}</td>
                        <td className="px-4 py-3">{s.house}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className={`mt-4 p-4 rounded-lg border-2 ${popiaConsent ? 'border-emerald-400 bg-emerald-50' : 'border-amber-300 bg-amber-50'}`}>
                <label className="flex items-start gap-3 cursor-pointer">
                  <input type="checkbox" checked={popiaConsent} onChange={e => setPopiaConsent(e.target.checked)} className="mt-1 w-4 h-4 rounded accent-emerald-600 cursor-pointer flex-shrink-0"/>
                  <span className="text-sm text-slate-700 leading-relaxed">
                    <strong className="text-slate-900">POPIA Compliance Confirmation</strong> — I confirm that the school has obtained the necessary consent from parents/guardians to collect and process the personal information of the learners listed in this file, in accordance with the <strong>Protection of Personal Information Act (POPIA), 2013</strong>. This data will be used solely for the purpose of managing sports day events and will not be shared with third parties without consent.
                  </span>
                </label>
              </div>
            </Card>
          )}
        </div>
      )}
    </div>
  );
};

// ==========================================
// 5. HOUSE SETTINGS MODULE
// ==========================================

const HouseSetupModule = ({ onBack, user, showToast }) => {
  const [houses, setHouses]     = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving]   = useState(false);

  useEffect(() => {
    const fetchHouses = async () => {
      setIsLoading(true);
      try {
        const { data: students } = await supabase.from('students').select('house').eq('school_id', user.school_id);
        const uniqueNames = [...new Set((students || []).map(s => s.house || 'Unassigned'))].filter(h => h !== 'Unassigned');
        const { data: saved }   = await supabase.from('school_houses').select('*').eq('school_id', user.school_id);
        setHouses(uniqueNames.map(name => {
          const s = (saved || []).find(h => h.house_name === name);
          return { name, color: s ? s.house_color : 'bg-slate-400' };
        }));
      } catch (e) { showToast('Failed to load houses', 'error'); } finally { setIsLoading(false); }
    };
    fetchHouses();
  }, [user]);

  const handleColorChange = (name, color) => setHouses(prev => prev.map(h => h.name === name ? { ...h, color } : h));

  const handleSave = async () => {
    setIsSaving(true);
    try {
      const payload = houses.map(h => ({ school_id: user.school_id, house_name: h.name, house_color: h.color }));
      const { error } = await supabase.from('school_houses').upsert(payload, { onConflict: 'school_id, house_name' });
      if (error) throw error;
      showToast('House colors successfully saved!');
      onBack();
    } catch (e) { showToast('Failed to save house colors. Check database schema.', 'error'); } finally { setIsSaving(false); }
  };

  return (
    <div className="space-y-6 max-w-2xl mx-auto">
      <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-700 pb-4">
        <div className="flex items-center gap-4">
          <Button onClick={onBack} variant="secondary" className="!px-3 !py-2"><ArrowLeft size={18}/></Button>
          <div>
            <h2 className="text-xl font-bold text-slate-900 dark:text-white">Manage Houses</h2>
            <p className="text-sm text-slate-500 dark:text-slate-400">Assign school colours to each house.</p>
          </div>
        </div>
        <Button onClick={handleSave} variant="primary" disabled={isSaving || isLoading}>
          {isSaving ? <><Loader2 className="animate-spin" size={18}/> Saving...</> : <><Save size={18}/> Save Colors</>}
        </Button>
      </div>
      <Card>
        {isLoading ? (
          <div className="text-center py-12"><Loader2 className="animate-spin mx-auto text-slate-400" size={32}/></div>
        ) : houses.length === 0 ? (
          <div className="text-center py-12 text-slate-500">No houses found. Please import students first.</div>
        ) : (
          <div className="space-y-4">
            {houses.map((house, idx) => (
              <div key={idx} className="flex items-center justify-between p-4 bg-slate-50 dark:bg-slate-700/50 border border-slate-200 dark:border-slate-600 rounded-xl">
                <div className="flex items-center gap-3">
                  <div className={`w-6 h-6 rounded-full shadow-sm ${house.color}`}></div>
                  <span className="font-bold text-slate-900 dark:text-white text-lg">{house.name}</span>
                </div>
                <select value={house.color} onChange={(e) => handleColorChange(house.name, e.target.value)}
                  className="px-3 py-2 border border-slate-300 rounded-lg outline-none focus:ring-2 focus:ring-sky-400 font-medium">
                  {TAILWIND_COLORS.map(c => <option key={c.class} value={c.class}>{c.label}</option>)}
                </select>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
};

// ==========================================
// 6. EVENT SETUP MODULE
// ==========================================

const PlanningModule = ({ user, showToast, defaultTab = 'events' }) => {
  const [tab, setTab] = useState(defaultTab);
  return (
    <div className="space-y-6">
      <div className="border-b border-slate-200 dark:border-slate-700">
        <div className="flex items-center justify-between pb-0">
          <div className="pb-4">
            <h1 className="text-2xl font-bold text-slate-900 dark:text-white">Planning</h1>
            <p className="text-slate-500 dark:text-slate-400 text-sm">Manage your sports day events and trial sessions</p>
          </div>
        </div>
        <div className="flex gap-1 -mb-px">
          {[['events', 'Events', Settings], ['trials', 'Trials', ClipboardList]].map(([id, label, Icon]) => (
            <button key={id} onClick={() => setTab(id)}
              className={`px-4 py-2.5 text-sm font-semibold border-b-2 transition-colors flex items-center gap-2 ${tab === id ? 'border-sky-500 text-sky-600 dark:text-sky-400' : 'border-transparent text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'}`}>
              <Icon size={15}/>{label}
            </button>
          ))}
        </div>
      </div>
      {tab === 'events' && <EventSetupModule user={user} showToast={showToast} embedded/>}
      {tab === 'trials' && <TrialSetupModule user={user} showToast={showToast} embedded/>}
    </div>
  );
};

const EventSetupModule = ({ onBack, user, showToast, embedded }) => {
  const [events, setEvents]               = useState([]);
  const [schoolRecords, setSchoolRecords] = useState([]);
  const [selectedEventId, setSelectedEventId] = useState(embedded ? null : 'new');
  const [isLoading, setIsLoading]         = useState(true);

  const [eventName, setEventName]     = useState('');
  const [eventDate, setEventDate]     = useState('');
  const [eventIsActive, setEventIsActive] = useState(true);
  const [parentCode, setParentCode]   = useState('');
  const [activities, setActivities]   = useState([]);

  const [schoolGenderType, setSchoolGenderType] = useState('Co-ed');
  const [presetParticipants, setPresetParticipants] = useState(2);
  const [newActivity, setNewActivity] = useState({ name: '', type: 'track', scoringType: 'metric', ageGroup: 'U14', gender: 'Boys', participantsPerHouse: 2, recordValue: '', recordHolder: '' });
  const [isSaving, setIsSaving]   = useState(false);
  const [modalConfig, setModalConfig] = useState({ isOpen: false, item: null, type: null, payload: null });
  const [eventIsLocked, setEventIsLocked] = useState(false);
  const [staffSeeAll, setStaffSeeAll] = useState(true);
  const [staffList, setStaffList] = useState([]);
  const [assignments, setAssignments] = useState({});
  const [lockConfirm, setLockConfirm]       = useState(false);
  const [endEventConfirm, setEndEventConfirm] = useState(false);
  const [openAssignDropdown, setOpenAssignDropdown] = useState(null);
  const [typeDefaults, setTypeDefaults]     = useState({});
  const [expandedActivity, setExpandedActivity] = useState(null);

  useEffect(() => {
    const fetchAll = async () => {
      setIsLoading(true);
      try {
        const { data: eData } = await supabase.from('events').select('*').eq('school_id', user.school_id).order('created_at', { ascending: false });
        setEvents(eData || []);
        const { data: rData } = await supabase.from('event_records').select('*').eq('school_id', user.school_id);
        setSchoolRecords(rData || []);
        setParentCode(Math.random().toString(36).substring(2, 10).toUpperCase());
        const { data: sData } = await supabase.from('users').select('id, first_name, last_name').eq('school_id', user.school_id).eq('role', 'staff');
        setStaffList(sData || []);
        const { data: tdData } = await supabase.from('activity_type_defaults').select('*').eq('school_id', user.school_id);
        const tdMap = {};
        (tdData || []).forEach(d => { tdMap[d.activity_type] = { attemptsEnabled: d.attempts_enabled, maxAttempts: d.max_attempts, tiebreakEnabled: d.tiebreak_enabled, tiebreakType: d.tiebreak_type, unit: d.unit, higherIsBetter: d.higher_is_better }; });
        setTypeDefaults(tdMap);
      } catch (err) { console.error('Error fetching data:', err); } finally { setIsLoading(false); }
    };
    fetchAll();
  }, [user]);

  const handleEventSelect = async (eventId) => {
    setSelectedEventId(eventId);
    if (!eventId || eventId === 'new') {
      setEventName(''); setEventDate(''); setActivities([]);
      setParentCode(Math.random().toString(36).substring(2, 10).toUpperCase());
      return;
    }
    const evt = events.find(e => e.id === eventId);
    if (!evt) return;
    setEventName(evt.name); setEventDate(evt.event_date); setParentCode(evt.parent_access_code); setEventIsActive(evt.is_active ?? true);
    setEventIsLocked(evt.is_locked ?? false);
    setStaffSeeAll(evt.staff_see_all ?? false);
    setIsLoading(true);
    try {
      const { data, error } = await supabase.from('event_activities').select('*').eq('event_id', eventId);
      if (error) throw error;
      const { data: aData } = await supabase.from('activity_assignments').select('event_activity_id, staff_id').eq('school_id', user.school_id);
      const map = {};
      (aData || []).forEach(a => {
        if (!map[a.event_activity_id]) map[a.event_activity_id] = [];
        map[a.event_activity_id].push(a.staff_id);
      });
      setAssignments(map);
      setActivities((data || []).map(a => {
        const rec = schoolRecords.find(r =>
          normalizeString(r.activity_name) === normalizeString(a.name) &&
          normalizeString(r.age_group)     === normalizeString(a.age_group) &&
          normalizeString(r.gender)        === normalizeString(a.gender)
        );
        return { id: a.id, name: a.name, type: a.activity_type, scoringType: a.scoring_type || 'metric', ageGroup: a.age_group, gender: a.gender, participantsPerHouse: a.participants_per_house || 2, recordValue: rec ? rec.record_value : '', recordHolder: rec ? rec.record_holder : '', attemptsEnabled: a.attempts_enabled ?? false, maxAttempts: a.max_attempts ?? 3, tiebreakEnabled: a.tiebreak_enabled ?? false, tiebreakType: a.tiebreak_type ?? 'sudden_death', unit: a.unit ?? 'm', higherIsBetter: a.higher_is_better ?? true };
      }));
    } catch (err) { console.error('Error fetching activities', err); } finally { setIsLoading(false); }
  };

  // FIX: Use a counter as part of the temp ID to avoid Date.now() collisions
  // inside a synchronous loop where all iterations share the same millisecond.
  const applyPreset = (type) => setModalConfig({ isOpen: true, type: 'preset', payload: type });

  const executePreset = () => {
    const type   = modalConfig.payload;
    const ages   = type === 'Primary' ? ['U10','U11','U12','U13','U14 (Open)'] : ['U14','U15','U16','U17','U18','Open'];
    const genders = schoolGenderType === 'Co-ed' ? ['Boys','Girls'] : [schoolGenderType === 'Boys Only' ? 'Boys' : 'Girls'];
    const newActs = [];
    let counter = 0;
    ages.forEach(age => {
      genders.forEach(gender => {
        const acts = [
          { name: 'High Jump', type: 'field' }, { name: 'Long Jump', type: 'field' },
          { name: 'Shotput', type: 'field' },   { name: '100m', type: 'track' },
          { name: 'Relays', type: 'track' },
        ];
        acts.forEach(act => {
          newActs.push({ id: `temp-${counter++}`, name: act.name, type: act.type, scoringType: 'metric', ageGroup: age, gender, participantsPerHouse: presetParticipants, recordValue: '', recordHolder: '' });
        });
        const distName = (age.includes('Open') || age === 'U18' || age === 'U19') ? '1500m' : '1200m';
        newActs.push({ id: `temp-${counter++}`, name: distName, type: 'long_distance', ageGroup: age, gender, participantsPerHouse: presetParticipants, recordValue: '', recordHolder: '' });
      });
    });
    setActivities(prev => [...prev, ...newActs]);
    setModalConfig({ isOpen: false, item: null, type: null, payload: null });
  };

  const handleAddActivity = (e) => {
    e.preventDefault();
    if (!newActivity.name.trim()) return;
    const isDup = activities.some(a => a.name.toLowerCase() === newActivity.name.toLowerCase() && a.ageGroup === newActivity.ageGroup && a.gender === newActivity.gender);
    if (isDup) { showToast('This exact activity already exists for this age group and gender.', 'error'); return; }
    const td = typeDefaults[newActivity.type] || {};
    setActivities(prev => [...prev, { ...newActivity, id: `temp-${Date.now()}`, attemptsEnabled: td.attemptsEnabled ?? false, maxAttempts: td.maxAttempts ?? 3, tiebreakEnabled: td.tiebreakEnabled ?? false, tiebreakType: td.tiebreakType ?? 'sudden_death', unit: td.unit ?? 'm', higherIsBetter: td.higherIsBetter ?? true }]);
    setNewActivity(prev => ({ ...prev, name: '', recordValue: '', recordHolder: '' }));
  };

  const handleUpdateActivityProp = (id, key, val) => setActivities(prev => prev.map(act => act.id === id ? { ...act, [key]: val } : act));

  const handleRecordKeyDown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const inputs = Array.from(document.querySelectorAll('.record-input'));
      const index  = inputs.indexOf(e.target);
      if (index > -1 && index < inputs.length - 1) inputs[index + 1].focus(); else e.target.blur();
    }
  };

  const executeAction = async () => {
    const { item, type } = modalConfig;
    if (type === 'preset') return executePreset();
    if (type === 'activity') {
      if (!item.startsWith('temp-')) { try { await supabase.from('event_activities').delete().eq('id', item); } catch (e) {} }
      setActivities(activities.filter(a => a.id !== item));
    } else if (type === 'event') {
      setIsSaving(true);
      try {
        await supabase.from('events').delete().eq('id', item).eq('school_id', user.school_id);
        setEvents(prev => prev.filter(e => e.id !== item));
        handleEventSelect(embedded ? null : 'new');
        showToast('Event deleted successfully.');
      } catch (e) { showToast('Failed to delete event.', 'error'); } finally { setIsSaving(false); }
    }
    setModalConfig({ isOpen: false, item: null, type: null, payload: null });
  };

  const handleToggleLock = async () => {
    const next = !eventIsLocked;
    setEventIsLocked(next);
    setEvents(prev => prev.map(e => e.id === selectedEventId ? { ...e, is_locked: next } : e));
    setLockConfirm(false);
    await supabase.from('events').update({ is_locked: next }).eq('id', selectedEventId).eq('school_id', user.school_id);
    showToast(next ? 'Event locked — staff cannot save new scores' : 'Event unlocked');
  };

  const handleEndEvent = async () => {
    setEndEventConfirm(false);
    await supabase.from('events').update({ is_locked: true, is_active: false }).eq('id', selectedEventId).eq('school_id', user.school_id);
    setEventIsLocked(true);
    setEventIsActive(false);
    setEvents(prev => prev.map(e => e.id === selectedEventId ? { ...e, is_locked: true, is_active: false } : e));
    showToast('Event ended — scoring locked and parent portal closed.');
  };

  const handleToggleStaffSeeAll = async () => {
    const next = !staffSeeAll;
    setStaffSeeAll(next);
    await supabase.from('events').update({ staff_see_all: next }).eq('id', selectedEventId).eq('school_id', user.school_id);
  };

  const handleSaveTypeDefault = async (actType, field, value) => {
    const current = typeDefaults[actType] || { attemptsEnabled: false, maxAttempts: 3, tiebreakEnabled: false, tiebreakType: 'sudden_death', unit: 'm', higherIsBetter: true };
    const updated = { ...current, [field]: value };
    setTypeDefaults(prev => ({ ...prev, [actType]: updated }));
    await supabase.from('activity_type_defaults').upsert({ school_id: user.school_id, activity_type: actType, attempts_enabled: updated.attemptsEnabled, max_attempts: updated.maxAttempts, tiebreak_enabled: updated.tiebreakEnabled, tiebreak_type: updated.tiebreakType, unit: updated.unit, higher_is_better: updated.higherIsBetter }, { onConflict: 'school_id,activity_type' });
  };

  const handleToggleAssignment = async (activityId, staffId) => {
    const current = assignments[activityId] || [];
    const isAssigned = current.includes(staffId);
    const next = isAssigned ? current.filter(id => id !== staffId) : [...current, staffId];
    setAssignments(prev => ({ ...prev, [activityId]: next }));
    if (isAssigned) {
      await supabase.from('activity_assignments').delete().eq('event_activity_id', activityId).eq('staff_id', staffId);
    } else {
      await supabase.from('activity_assignments').insert({ event_activity_id: activityId, staff_id: staffId, school_id: user.school_id });
    }
  };

  const handleSaveEvent = async () => {
    if (!eventName || !eventDate) { showToast('Please provide an event name and date.', 'error'); return; }
    setIsSaving(true);
    try {
      let targetEventId = selectedEventId;
      if (selectedEventId === 'new') {
        const { data: evtData, error: evtErr } = await supabase.from('events').insert({ school_id: user.school_id, name: eventName, event_date: eventDate, parent_access_code: parentCode, is_active: eventIsActive }).select().single();
        if (evtErr) throw evtErr;
        targetEventId = evtData.id;
      } else {
        const { error: evtErr } = await supabase.from('events').update({ name: eventName, event_date: eventDate, is_active: eventIsActive }).eq('id', selectedEventId).eq('school_id', user.school_id);
        if (evtErr) throw evtErr;
      }

      const mapActivity = (a, extra = {}) => ({ ...extra, name: a.name.trim(), activity_type: a.type, scoring_type: a.scoringType || 'metric', age_group: a.ageGroup, gender: a.gender, participants_per_house: a.participantsPerHouse, attempts_enabled: a.attemptsEnabled ?? false, max_attempts: a.maxAttempts ?? 3, tiebreak_enabled: a.tiebreakEnabled ?? false, tiebreak_type: a.tiebreakType ?? 'sudden_death', unit: a.unit ?? 'm', higher_is_better: a.higherIsBetter ?? true });
      const toInsert = activities.filter(a => a.id.startsWith('temp-')).map(a => mapActivity(a, { event_id: targetEventId }));
      const toUpdate = activities.filter(a => !a.id.startsWith('temp-')).map(a => mapActivity(a, { id: a.id, event_id: targetEventId }));

      if (toInsert.length > 0) await supabase.from('event_activities').insert(toInsert);
      if (toUpdate.length > 0) {
        const { error: updErr } = await supabase.from('event_activities').upsert(toUpdate, { onConflict: 'id' });
        if (updErr) throw updErr;
      }

      // A record needs only a value; the holder's name is optional (often unknown for old records)
      const recordsToInsert = activities.filter(a => parseFloat(String(a.recordValue ?? '').replace(',', '.')) > 0).map(a => ({
        school_id: user.school_id, activity_name: a.name.trim(),
        age_group: a.ageGroup.replace(/[\s/\\-]/g, ''), gender: a.gender,
        record_value: parseFloat(String(a.recordValue).replace(',', '.')), record_holder: (a.recordHolder || '').trim(),
      }));
      if (recordsToInsert.length > 0) {
        const { error: recErr } = await supabase.from('event_records').upsert(recordsToInsert, { onConflict: 'school_id, activity_name, age_group, gender' });
        if (recErr) throw recErr;
        const { data: freshRecs } = await supabase.from('event_records').select('*').eq('school_id', user.school_id);
        if (freshRecs) setSchoolRecords(freshRecs);
      }

      showToast('Event saved successfully!');
      if (!embedded && onBack) {
        onBack();
      } else {
        if (selectedEventId === 'new') {
          setEvents(prev => [{ id: targetEventId, name: eventName, event_date: eventDate, is_active: eventIsActive, is_locked: false, parent_access_code: parentCode }, ...prev]);
          setSelectedEventId(targetEventId);
        } else {
          setEvents(prev => prev.map(e => e.id === selectedEventId ? { ...e, name: eventName, event_date: eventDate, is_active: eventIsActive } : e));
        }
      }
    } catch (err) { showToast('Failed to save the event. ' + (err.message || ''), 'error'); } finally { setIsSaving(false); }
  };

  return (
    <div className="space-y-6 relative">
      <ConfirmModal
        isOpen={modalConfig.isOpen}
        title={modalConfig.type === 'event' ? 'Delete Event' : modalConfig.type === 'preset' ? 'Apply Preset' : 'Delete Activity'}
        message={modalConfig.type === 'event' ? `Delete "${eventName}"? This will permanently erase ALL activities and results recorded for this event. This cannot be undone.` : modalConfig.type === 'preset' ? `This will auto-generate standard ${modalConfig.payload} School events based on your gender settings.\n\nContinue?` : 'Are you sure? This will delete this activity and any results recorded for it.'}
        onConfirm={executeAction} onCancel={() => setModalConfig({ isOpen: false, item: null, type: null, payload: null })}
      />
      <ConfirmModal
        isOpen={lockConfirm}
        title={eventIsLocked ? 'Unlock Event' : 'Lock Event'}
        message={eventIsLocked ? 'Unlock this event? Staff will be able to enter and edit scores again.' : 'Lock this event? Staff will not be able to save any new scores until you unlock it.'}
        confirmText={eventIsLocked ? 'Unlock' : 'Lock'}
        onConfirm={handleToggleLock}
        onCancel={() => setLockConfirm(false)}
      />
      <ConfirmModal
        isOpen={endEventConfirm}
        title="End Event"
        message={`Are you sure you want to end "${eventName}"?\n\nThis will:\n• Lock scoring — staff cannot enter any more results\n• Close the parent portal\n\nYou can reopen the event manually afterwards if needed.`}
        confirmText="End Event"
        onConfirm={handleEndEvent}
        onCancel={() => setEndEventConfirm(false)}
      />

      {!embedded && (
      <div className="flex items-center justify-between border-b border-slate-200 pb-4">
        <div className="flex items-center gap-4">
          <Button onClick={onBack} variant="secondary" className="!px-3 !py-2"><ArrowLeft size={18}/></Button>
          <div><h2 className="text-xl font-bold text-slate-900">Event Manager</h2><p className="text-sm text-slate-500">Create new events or edit existing ones.</p></div>
        </div>
        <div className="flex gap-2">
          {selectedEventId !== 'new' && (
            <button onClick={() => setLockConfirm(true)}
              className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-semibold border transition-colors ${eventIsLocked ? 'bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-700 text-amber-600 dark:text-amber-400 hover:bg-amber-100' : 'bg-slate-100 dark:bg-slate-700 border-slate-200 dark:border-slate-600 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-600'}`}>
              {eventIsLocked ? <><Lock size={15}/> Locked</> : <><Unlock size={15}/> Lock</>}
            </button>
          )}
          {selectedEventId !== 'new' && eventIsActive && (
            <button onClick={() => setEndEventConfirm(true)}
              className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-semibold border transition-colors bg-rose-50 dark:bg-rose-900/20 border-rose-200 dark:border-rose-700 text-rose-600 dark:text-rose-400 hover:bg-rose-100">
              <FlagOff size={15}/> End Event
            </button>
          )}
          {selectedEventId !== 'new' && <Button onClick={() => setModalConfig({ isOpen: true, item: selectedEventId, type: 'event' })} variant="danger" disabled={isSaving}><Trash2 size={18}/></Button>}
          <Button onClick={handleSaveEvent} variant="success" disabled={isSaving}>
            {isSaving ? <><Loader2 className="animate-spin" size={18}/> Saving...</> : selectedEventId === 'new' ? 'Create Event' : 'Update Event'}
          </Button>
        </div>
      </div>
      )}

      {embedded && (
        <div className="space-y-6">
          <div className="flex items-center justify-between">
            <p className="text-sm text-slate-500 dark:text-slate-400">Click an event to edit it, or create a new one.</p>
            <Button onClick={() => handleEventSelect('new')} variant="primary"><Plus size={16} className="mr-1"/> New Event</Button>
          </div>

          {isLoading && !selectedEventId ? (
            <div className="text-center py-8"><Loader2 className="animate-spin mx-auto text-slate-400" size={28}/></div>
          ) : events.length === 0 ? (
            <div className="text-center py-12 border-2 border-dashed border-slate-200 dark:border-slate-700 rounded-xl">
              <Calendar className="mx-auto mb-3 text-slate-300 dark:text-slate-600" size={40}/>
              <p className="font-semibold text-slate-500 dark:text-slate-400">No events yet</p>
              <p className="text-sm text-slate-400 dark:text-slate-500 mt-1">Click "New Event" to get started.</p>
            </div>
          ) : (
            <motion.div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3" variants={staggerContainer} initial="initial" animate="animate">
              {events.map(evt => {
                const isSelected = selectedEventId === evt.id;
                const ended = evt.is_locked && !evt.is_active;
                const locked = evt.is_locked && !ended;
                return (
                  <motion.button variants={staggerItem} key={evt.id} onClick={() => handleEventSelect(evt.id)}
                    className={`text-left p-4 rounded-xl border-2 transition-all duration-200 backdrop-blur-sm ${
                      isSelected
                        ? 'border-sky-500 bg-sky-50/90 dark:bg-sky-900/30 shadow-md shadow-sky-100 dark:shadow-sky-900/20'
                        : ended
                        ? 'border-rose-200 dark:border-rose-800 bg-rose-50/80 dark:bg-rose-900/10 hover:border-rose-300 hover:shadow-md'
                        : locked
                        ? 'border-amber-300 dark:border-amber-700 bg-amber-50/80 dark:bg-amber-900/10 hover:border-amber-400 hover:shadow-md'
                        : 'border-white/80 dark:border-slate-700/80 bg-white/60 dark:bg-slate-800/60 hover:border-sky-200 dark:hover:border-slate-600 hover:shadow-md'
                    }`}>
                    <div className="flex items-start justify-between gap-2 mb-1">
                      <span className="font-semibold text-slate-900 dark:text-white text-sm leading-tight">{evt.name}</span>
                      {ended ? <FlagOff size={14} className="text-rose-400 flex-shrink-0 mt-0.5"/> : locked && <Lock size={14} className="text-amber-500 flex-shrink-0 mt-0.5"/>}
                    </div>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      {new Date(evt.event_date + 'T12:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}
                    </p>
                    <div className="flex gap-1.5 mt-2.5 flex-wrap">
                      {ended ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 dark:bg-rose-900/40 text-rose-600 dark:text-rose-300">
                          <FlagOff size={9}/> Ended
                        </span>
                      ) : locked ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300">
                          <Lock size={9}/> Locked
                        </span>
                      ) : null}
                      {!ended && (
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${evt.is_active ? 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300' : 'bg-slate-100 dark:bg-slate-700 text-slate-500 dark:text-slate-400'}`}>
                          {evt.is_active ? 'Live' : 'Archived'}
                        </span>
                      )}
                    </div>
                  </motion.button>
                );
              })}
            </motion.div>
          )}

          {selectedEventId && (
            <div className="border-t border-slate-200 dark:border-slate-700 pt-6 space-y-5">
              <div className="flex items-center justify-between gap-4 flex-wrap">
                <h3 className="text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  {selectedEventId === 'new' ? <><Plus size={18} className="text-sky-500"/> New Event</> : <><Calendar size={18} className="text-sky-500"/> {eventName || 'Edit Event'}</>}
                </h3>
                <div className="flex gap-2 flex-wrap items-center">
                  {selectedEventId !== 'new' && (
                    <button onClick={() => setLockConfirm(true)}
                      className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-semibold border transition-colors ${eventIsLocked ? 'bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-700 text-amber-600 dark:text-amber-400 hover:bg-amber-100' : 'bg-slate-100 dark:bg-slate-700 border-slate-200 dark:border-slate-600 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-600'}`}>
                      {eventIsLocked ? <><Lock size={15}/> Locked</> : <><Unlock size={15}/> Lock</>}
                    </button>
                  )}
                  {selectedEventId !== 'new' && eventIsActive && (
                    <button onClick={() => setEndEventConfirm(true)}
                      className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-semibold border transition-colors bg-rose-50 dark:bg-rose-900/20 border-rose-200 dark:border-rose-700 text-rose-600 dark:text-rose-400 hover:bg-rose-100">
                      <FlagOff size={15}/> End Event
                    </button>
                  )}
                  {selectedEventId !== 'new' && (
                    <Button onClick={() => setModalConfig({ isOpen: true, item: selectedEventId, type: 'event' })} variant="danger" disabled={isSaving}><Trash2 size={16}/></Button>
                  )}
                  <Button onClick={handleSaveEvent} variant="success" disabled={isSaving}>
                    {isSaving ? <><Loader2 className="animate-spin" size={16}/> Saving...</> : selectedEventId === 'new' ? 'Create Event' : 'Update Event'}
                  </Button>
                  <button onClick={() => setSelectedEventId(null)} className="p-2 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors" title="Close"><X size={18}/></button>
                </div>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                <div className="space-y-4 lg:col-span-1">
                  <Card>
                    <h3 className="font-semibold text-slate-900 dark:text-white border-b dark:border-slate-700 pb-2 mb-4 flex items-center gap-2"><Calendar size={18}/> Event Details</h3>
                    <div className="space-y-4">
                      <div><label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">Event Name</label><input type="text" value={eventName} onChange={(e) => setEventName(e.target.value)} placeholder="e.g., Annual Inter-House Athletics" className="w-full px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-lg focus:ring-2 focus:ring-sky-400 outline-none bg-white dark:bg-slate-700 dark:text-white"/></div>
                      <div><label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">Date</label><input type="date" value={eventDate} onChange={(e) => setEventDate(e.target.value)} className="w-full px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-lg focus:ring-2 focus:ring-sky-400 outline-none bg-white dark:bg-slate-700 dark:text-white"/></div>
                      <div className={`flex items-center justify-between p-3 rounded-lg border-2 ${eventIsActive ? 'border-emerald-400 bg-emerald-50 dark:bg-emerald-900/20 dark:border-emerald-700' : 'border-slate-300 bg-slate-50 dark:border-slate-600 dark:bg-slate-700/30'}`}>
                        <div>
                          <p className="text-sm font-semibold text-slate-800 dark:text-slate-200">{eventIsActive ? 'Event is Live' : 'Event is Archived'}</p>
                          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{eventIsActive ? 'Parent portal is open.' : 'Parent portal is closed.'}</p>
                        </div>
                        <button type="button" onClick={() => setEventIsActive(p => !p)} className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none ${eventIsActive ? 'bg-emerald-500' : 'bg-slate-300'}`}>
                          <span className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${eventIsActive ? 'translate-x-6' : 'translate-x-1'}`}/>
                        </button>
                      </div>
                      {selectedEventId !== 'new' && (
                        <>
                          <div className="flex items-center justify-between p-3 rounded-lg border-2 border-slate-200 dark:border-slate-600 bg-slate-50 dark:bg-slate-700/30">
                            <div>
                              <p className="text-sm font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">{eventIsLocked ? <Lock size={14} className="text-amber-500"/> : <Unlock size={14} className="text-slate-400"/>} {eventIsLocked ? 'Scoring Locked' : 'Scoring Open'}</p>
                              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{eventIsLocked ? 'Staff cannot save new scores.' : 'Staff can enter and save scores.'}</p>
                            </div>
                            <button type="button" onClick={() => setLockConfirm(true)} className={`flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${eventIsLocked ? 'bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-700 text-amber-600 dark:text-amber-400' : 'bg-white dark:bg-slate-700 border-slate-300 dark:border-slate-500 text-slate-600 dark:text-slate-300 hover:border-amber-300'}`}>
                              {eventIsLocked ? 'Unlock' : 'Lock'}
                            </button>
                          </div>
                          <div className={`flex items-center justify-between p-3 rounded-lg border-2 ${staffSeeAll ? 'border-amber-400 dark:border-amber-600 bg-amber-50 dark:bg-amber-900/20' : 'border-slate-200 dark:border-slate-600 bg-slate-50 dark:bg-slate-700/30'}`}>
                            <div>
                              <p className="text-sm font-semibold text-slate-800 dark:text-slate-200">Show all activities to staff</p>
                              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{staffSeeAll ? 'Staff can see and score all activities — use assignments to restrict.' : 'Assign specific activities to each staff member below.'}</p>
                              {staffSeeAll && <p className="text-xs text-amber-700 dark:text-amber-400 mt-1 font-medium">Warning: staff are not restricted to assigned activities.</p>}
                            </div>
                            <button type="button" onClick={handleToggleStaffSeeAll} className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none ${staffSeeAll ? 'bg-sky-500' : 'bg-slate-300 dark:bg-slate-600'}`}>
                              <span className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${staffSeeAll ? 'translate-x-6' : 'translate-x-1'}`}/>
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  </Card>

                  <Card className="bg-sky-50 dark:bg-sky-900/20 border-sky-200 dark:border-sky-800">
                    <h3 className="font-semibold text-sky-900 dark:text-sky-300 border-b border-sky-200 dark:border-sky-800 pb-2 mb-4 flex items-center gap-2"><Key size={18}/> Parent Access Code</h3>
                    <p className="text-sm text-sky-700 dark:text-sky-400 mb-3">Share this code with parents to view the live leaderboard.</p>
                    <div className="bg-white dark:bg-slate-800 px-4 py-3 rounded-lg border border-sky-200 dark:border-sky-700 text-center text-2xl font-mono font-bold tracking-widest text-slate-800 dark:text-white mb-3">{parentCode}</div>
                    <div className="grid grid-cols-2 gap-2">
                      <button onClick={() => { navigator.clipboard.writeText(parentCode); showToast('Code copied!'); }}
                        className="flex items-center justify-center gap-2 px-3 py-2 rounded-xl bg-white dark:bg-slate-800 border border-sky-200 dark:border-sky-700 text-sky-700 dark:text-sky-400 text-sm font-semibold hover:bg-sky-50 dark:hover:bg-sky-900/30 transition-colors">
                        <Save size={14}/> Copy Code
                      </button>
                      {selectedEventId !== 'new' ? (
                        <button onClick={() => { const msg = `🏆 SportsDay Live!\n\nJoin us today using access code: *${parentCode}*\n\nOpen the parent portal at: ${window.location.origin}/#/parent`; window.open(`https://wa.me/?text=${encodeURIComponent(msg)}`, '_blank'); }}
                          className="flex items-center justify-center gap-2 px-3 py-2 rounded-xl bg-green-500 hover:bg-green-600 text-white text-sm font-semibold transition-colors">
                          <Smartphone size={14}/> WhatsApp
                        </button>
                      ) : (
                        <span className="flex items-center justify-center gap-2 px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-700 text-slate-400 text-sm font-semibold cursor-not-allowed" title="Save the event first">
                          <Smartphone size={14}/> WhatsApp
                        </span>
                      )}
                    </div>
                    {selectedEventId === 'new' && (
                      <button onClick={() => setParentCode(Math.random().toString(36).substring(2, 10).toUpperCase())}
                        className="w-full mt-2 text-xs text-sky-600 dark:text-sky-400 hover:underline text-center">
                        Regenerate code
                      </button>
                    )}
                  </Card>

                  <Card>
                    <h3 className="font-semibold text-slate-900 dark:text-white border-b dark:border-slate-700 pb-2 mb-4 flex items-center gap-2"><Settings size={18}/> Scoring Defaults by Type</h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mb-4">Set once — new activities inherit these. Override per-activity with the <Settings size={11} className="inline"/> button in the activity list.</p>
                    <div className="space-y-4">
                      {[
                        { type: 'track',         label: 'Track',         defaultUnit: 'seconds', defaultHigher: false },
                        { type: 'field',          label: 'Field',         defaultUnit: 'm',       defaultHigher: true  },
                        { type: 'long_distance',  label: 'Long Distance', defaultUnit: 'minutes', defaultHigher: false },
                      ].map(({ type, label, defaultUnit, defaultHigher }) => {
                        const d = typeDefaults[type] || { attemptsEnabled: false, maxAttempts: 3, tiebreakEnabled: false, tiebreakType: 'sudden_death', unit: defaultUnit, higherIsBetter: defaultHigher };
                        return (
                          <div key={type} className="border border-slate-200 dark:border-slate-700 rounded-xl p-3 space-y-3">
                            <p className="text-sm font-semibold text-slate-800 dark:text-slate-200">{label}</p>
                            <div className="flex items-center justify-between">
                              <div>
                                <p className="text-xs font-medium text-slate-700 dark:text-slate-300">Multiple attempts</p>
                                <p className="text-[11px] text-slate-400">Best attempt counts as result</p>
                              </div>
                              <button type="button" onClick={() => handleSaveTypeDefault(type, 'attemptsEnabled', !d.attemptsEnabled)}
                                className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${d.attemptsEnabled ? 'bg-sky-500' : 'bg-slate-300 dark:bg-slate-600'}`}>
                                <span className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${d.attemptsEnabled ? 'translate-x-[18px]' : 'translate-x-[3px]'}`}/>
                              </button>
                            </div>
                            {d.attemptsEnabled && (
                              <>
                                <div className="flex items-center gap-2">
                                  <p className="text-xs text-slate-500 dark:text-slate-400 flex-1">Max attempts</p>
                                  <div className="flex gap-1">
                                    {[2,3,5].map(n => (
                                      <button key={n} type="button" onClick={() => handleSaveTypeDefault(type, 'maxAttempts', n)}
                                        className={`w-8 h-7 rounded text-xs font-semibold border transition-colors ${d.maxAttempts === n ? 'bg-sky-500 text-white border-sky-500' : 'border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-300 hover:border-sky-400'}`}>
                                        {n}
                                      </button>
                                    ))}
                                  </div>
                                </div>
                                <div className="flex items-center justify-between">
                                  <div>
                                    <p className="text-xs font-medium text-slate-700 dark:text-slate-300">Tie-break (sudden death)</p>
                                    <p className="text-[11px] text-slate-400">Jump-off / throw-off rounds</p>
                                  </div>
                                  <button type="button" onClick={() => handleSaveTypeDefault(type, 'tiebreakEnabled', !d.tiebreakEnabled)}
                                    className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${d.tiebreakEnabled ? 'bg-amber-500' : 'bg-slate-300 dark:bg-slate-600'}`}>
                                    <span className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${d.tiebreakEnabled ? 'translate-x-[18px]' : 'translate-x-[3px]'}`}/>
                                  </button>
                                </div>
                              </>
                            )}
                            <div className="flex items-center gap-2 pt-1 border-t border-slate-100 dark:border-slate-700">
                              <p className="text-xs text-slate-500 dark:text-slate-400 flex-1">Unit</p>
                              <select value={d.unit} onChange={e => handleSaveTypeDefault(type, 'unit', e.target.value)}
                                className="text-xs px-2 py-1 border border-slate-300 dark:border-slate-600 rounded bg-white dark:bg-slate-700 dark:text-white outline-none">
                                <option value="m">m</option>
                                <option value="cm">cm</option>
                                <option value="seconds">seconds</option>
                                <option value="minutes">minutes</option>
                              </select>
                              <select value={d.higherIsBetter ? 'higher' : 'lower'} onChange={e => handleSaveTypeDefault(type, 'higherIsBetter', e.target.value === 'higher')}
                                className="text-xs px-2 py-1 border border-slate-300 dark:border-slate-600 rounded bg-white dark:bg-slate-700 dark:text-white outline-none">
                                <option value="higher">Higher wins</option>
                                <option value="lower">Lower wins</option>
                              </select>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </Card>
                </div>

                <div className="space-y-6 lg:col-span-2">
                  <Card className="!p-4">
                    <div className="flex flex-col xl:flex-row items-start xl:items-center justify-between border-b dark:border-slate-700 pb-3 mb-4 gap-4">
                      <h3 className="font-semibold text-slate-900 dark:text-white flex items-center gap-2"><Activity size={18}/> Activity Builder</h3>
                      <div className="flex flex-wrap items-center gap-2 bg-slate-50 dark:bg-slate-700/50 p-2 rounded-lg border border-slate-200 dark:border-slate-600">
                        <select value={schoolGenderType} onChange={e => setSchoolGenderType(e.target.value)} className="text-sm px-2 py-1.5 border border-slate-300 dark:border-slate-600 rounded bg-white dark:bg-slate-700 dark:text-white outline-none">
                          <option value="Co-ed">Co-ed</option><option value="Boys Only">Boys Only</option><option value="Girls Only">Girls Only</option>
                        </select>
                        <div className="flex items-center gap-2 px-2 border-l border-slate-300 dark:border-slate-600">
                          <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">Kids/House:</span>
                          <input type="number" min="1" max="50" value={presetParticipants} onChange={(e) => setPresetParticipants(parseInt(e.target.value)||1)} className="w-12 px-1 py-1 text-sm border border-slate-300 dark:border-slate-600 rounded outline-none text-center bg-white dark:bg-slate-700 dark:text-white"/>
                        </div>
                        <Button onClick={() => applyPreset('Primary')} variant="secondary" className="!text-xs !py-1.5">Primary Preset</Button>
                        <Button onClick={() => applyPreset('High')}    variant="secondary" className="!text-xs !py-1.5">High School Preset</Button>
                      </div>
                    </div>

                    <form onSubmit={handleAddActivity} className="bg-slate-50 dark:bg-slate-700/30 p-4 rounded-lg border border-slate-200 dark:border-slate-600 mb-6 space-y-3">
                      <div className="flex flex-wrap gap-3 items-end">
                        <div className="w-full sm:w-auto flex-1 min-w-[120px]"><label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1 uppercase tracking-wider">Age Group</label><select value={newActivity.ageGroup} onChange={(e) => setNewActivity({...newActivity, ageGroup: e.target.value})} className="w-full px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-lg outline-none bg-white dark:bg-slate-700 dark:text-white">{['U10','U11','U12','U13','U14','U15','U16','U17','U18','U19','Open','U14 (Open)','U19 (Open)'].map(a => <option key={a} value={a}>{a}</option>)}</select></div>
                        <div className="w-full sm:w-auto flex-1 min-w-[100px]"><label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1 uppercase tracking-wider">Gender</label><select value={newActivity.gender} onChange={(e) => setNewActivity({...newActivity, gender: e.target.value})} className="w-full px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-lg outline-none bg-white dark:bg-slate-700 dark:text-white"><option value="Boys">Boys</option><option value="Girls">Girls</option><option value="Mixed">Mixed</option></select></div>
                        <div className="w-full sm:w-auto flex-1 min-w-[120px]"><label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1 uppercase tracking-wider">Type</label><select value={newActivity.type} onChange={(e) => setNewActivity({...newActivity, type: e.target.value})} className="w-full px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-lg outline-none bg-white dark:bg-slate-700 dark:text-white"><option value="track">Track (Time)</option><option value="field">Field (Dist)</option><option value="long_distance">Long Dist</option></select></div>
                        <div className="w-full sm:w-auto flex-1 min-w-[130px]"><label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1 uppercase tracking-wider">Scoring</label><select value={newActivity.scoringType} onChange={(e) => setNewActivity({...newActivity, scoringType: e.target.value})} className="w-full px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-lg outline-none bg-white dark:bg-slate-700 dark:text-white"><option value="metric">Metric (Time/Dist)</option><option value="placing">Placing (1st/2nd…)</option></select></div>
                        <div className="w-full sm:w-auto flex-1 min-w-[100px]"><label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1 uppercase tracking-wider">Kids/House</label><input type="number" min="1" max="50" value={newActivity.participantsPerHouse} onChange={(e) => setNewActivity({...newActivity, participantsPerHouse: parseInt(e.target.value)||2})} className="w-full px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-lg outline-none bg-white dark:bg-slate-700 dark:text-white text-center"/></div>
                        <div className="w-full sm:w-auto flex-[2] min-w-[150px]"><label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1 uppercase tracking-wider">Activity Name</label><input type="text" value={newActivity.name} onChange={(e) => setNewActivity({...newActivity, name: e.target.value})} placeholder="e.g., 100m Sprint" className="w-full px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-lg outline-none bg-white dark:bg-slate-700 dark:text-white"/></div>
                      </div>
                      <div className="flex flex-wrap sm:flex-nowrap gap-3 items-end pt-2 border-t border-slate-200 dark:border-slate-600">
                        <div className="w-full sm:w-auto flex-1"><label className="block text-xs font-medium text-amber-600 mb-1 uppercase tracking-wider flex items-center gap-1"><Trophy size={12}/> Record Value</label><input type="number" step="0.01" value={newActivity.recordValue} onChange={(e) => setNewActivity({...newActivity, recordValue: e.target.value})} placeholder="e.g., 12.45" className="w-full px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-lg outline-none bg-white dark:bg-slate-700 dark:text-white"/></div>
                        <div className="w-full sm:w-auto flex-[2]"><label className="block text-xs font-medium text-amber-600 mb-1 uppercase tracking-wider">Record Holder Name</label><input type="text" value={newActivity.recordHolder} onChange={(e) => setNewActivity({...newActivity, recordHolder: e.target.value})} placeholder="e.g., Jason B. (Red House)" className="w-full px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-lg outline-none bg-white dark:bg-slate-700 dark:text-white"/></div>
                        <Button type="submit" variant="primary" className="w-full sm:w-auto mt-2 sm:mt-0"><Plus size={20}/> Add</Button>
                      </div>
                    </form>

                    {isLoading ? (
                      <div className="text-center py-8"><Loader2 className="animate-spin mx-auto text-slate-400"/></div>
                    ) : activities.length === 0 ? (
                      <div className="text-center py-8 text-slate-500 dark:text-slate-400 border-2 border-dashed border-slate-200 dark:border-slate-600 rounded-lg">No activities added yet.</div>
                    ) : (
                      <>
                        <div className="md:hidden border border-slate-200 dark:border-slate-700 rounded-lg divide-y divide-slate-100 dark:divide-slate-700 max-h-[500px] overflow-y-auto">
                          {activities.map(act => (
                            <div key={act.id} className="px-4 py-3 flex items-start gap-3">
                              <div className="flex-1 min-w-0">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="font-bold text-slate-900 dark:text-white text-sm">{act.name}</span>
                                  <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-200 dark:bg-slate-600 text-slate-600 dark:text-slate-300">{act.type.replace('_',' ').toUpperCase()}</span>
                                </div>
                                <p className="text-xs text-slate-400 dark:text-slate-500 mt-0.5">
                                  <span className="font-semibold">{act.ageGroup}</span> · <span className={act.gender === 'Boys' ? 'text-blue-500' : act.gender === 'Girls' ? 'text-pink-500' : 'text-purple-500'}>{act.gender}</span> · {act.participantsPerHouse || 2} per house
                                  {act.recordValue && <span className="ml-1 text-amber-600 dark:text-amber-400"> · {act.recordValue}</span>}
                                </p>
                                {!staffSeeAll && selectedEventId !== 'new' && !act.id.startsWith('temp-') && (
                                  <div className="mt-2 flex flex-wrap gap-1 items-center">
                                    {(assignments[act.id] || []).map(sid => {
                                      const s = staffList.find(st => st.id === sid);
                                      if (!s) return null;
                                      return (
                                        <button key={sid} onClick={() => handleToggleAssignment(act.id, sid)}
                                          className="flex items-center gap-1 px-2 py-0.5 rounded-full bg-sky-100 dark:bg-sky-900/40 text-sky-700 dark:text-sky-300 text-xs font-semibold hover:bg-red-100 dark:hover:bg-red-900/30 hover:text-red-600 transition-colors">
                                          {s.first_name[0]}{s.last_name[0]} <X size={10}/>
                                        </button>
                                      );
                                    })}
                                    <div className="relative">
                                      <button onClick={() => setOpenAssignDropdown(openAssignDropdown === act.id ? null : act.id)}
                                        className="w-6 h-6 rounded-full bg-slate-200 dark:bg-slate-600 text-slate-500 dark:text-slate-300 text-xs font-bold hover:bg-sky-200 dark:hover:bg-sky-800 transition-colors flex items-center justify-center">
                                        <Plus size={12}/>
                                      </button>
                                      {openAssignDropdown === act.id && (
                                        <div className="absolute left-0 top-7 z-20 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-600 rounded-lg shadow-lg min-w-[140px] py-1">
                                          {staffList.filter(s => !(assignments[act.id] || []).includes(s.id)).map(s => (
                                            <button key={s.id} onClick={() => { handleToggleAssignment(act.id, s.id); setOpenAssignDropdown(null); }}
                                              className="w-full text-left px-3 py-1.5 text-xs hover:bg-sky-50 dark:hover:bg-sky-900/30 text-slate-700 dark:text-slate-300">
                                              {s.first_name} {s.last_name}
                                            </button>
                                          ))}
                                          {staffList.filter(s => !(assignments[act.id] || []).includes(s.id)).length === 0 && (
                                            <p className="px-3 py-1.5 text-xs text-slate-400">All staff assigned</p>
                                          )}
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                )}
                              </div>
                              <button onClick={() => setModalConfig({ isOpen: true, item: act.id, type: 'activity' })} className="text-red-400 hover:text-red-600 p-1 flex-shrink-0 transition-colors"><Trash2 size={16}/></button>
                            </div>
                          ))}
                        </div>
                        <div className="hidden md:block overflow-x-auto border border-slate-200 dark:border-slate-700 rounded-lg max-h-[500px] overflow-y-auto">
                          <table className="w-full text-sm text-left">
                            <thead className="bg-slate-50 dark:bg-slate-700/60 text-slate-600 dark:text-slate-300 border-b border-slate-200 dark:border-slate-600 sticky top-0 z-10">
                              <tr>
                                <th className="px-4 py-3 font-semibold sticky left-0 bg-white dark:bg-slate-800 z-10">Activity</th>
                                <th className="px-4 py-3 font-semibold text-center">Kids/House</th>
                                <th className="px-4 py-3 font-semibold text-amber-600"><div className="flex items-center gap-1"><Trophy size={14}/> Edit Record</div></th>
                                {!staffSeeAll && selectedEventId !== 'new' && <th className="px-4 py-3 font-semibold text-slate-600 dark:text-slate-300">Assigned Staff</th>}
                                <th className="px-4 py-3 text-right font-semibold">Action</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 dark:divide-slate-700">
                              {activities.map(act => (<React.Fragment key={act.id}>
                                <tr className="hover:bg-slate-50 dark:hover:bg-slate-700/30 group">
                                  <td className="px-4 py-3 sticky left-0 bg-white dark:bg-slate-800 z-10 shadow-[2px_0_4px_-2px_rgba(0,0,0,0.08)]">
                                    <div className="font-semibold text-slate-900 dark:text-white">{act.name}</div>
                                    <div className="flex items-center gap-1.5 mt-0.5">
                                      <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-slate-700 dark:bg-slate-500 text-white">{act.ageGroup}</span>
                                      <span className={`text-[10px] font-semibold ${act.gender === 'Boys' ? 'text-blue-600' : act.gender === 'Girls' ? 'text-pink-600' : 'text-purple-600'}`}>{act.gender}</span>
                                      <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-200 dark:bg-slate-600 text-slate-600 dark:text-slate-300">{act.type.replace('_', ' ').toUpperCase()}</span>
                                    </div>
                                  </td>
                                  <td className="px-4 py-3 text-center font-semibold text-slate-700 dark:text-slate-300"><input type="number" min="1" max="100" value={act.participantsPerHouse || 2} onChange={(e) => handleUpdateActivityProp(act.id, 'participantsPerHouse', parseInt(e.target.value)||1)} className="w-16 px-2 py-1 text-center border border-slate-300 dark:border-slate-600 rounded outline-none focus:ring-2 focus:ring-sky-400 bg-white dark:bg-slate-700 dark:text-white"/></td>
                                  <td className="px-4 py-3"><div className="flex items-center gap-2 opacity-50 group-hover:opacity-100 transition-opacity focus-within:opacity-100"><input type="number" step="0.01" value={act.recordValue || ''} onChange={(e) => handleUpdateActivityProp(act.id, 'recordValue', e.target.value)} onKeyDown={handleRecordKeyDown} placeholder="Val" className="record-input w-16 px-2 py-1 text-xs border border-slate-300 dark:border-slate-600 rounded outline-none focus:ring-2 focus:ring-amber-500 bg-white dark:bg-slate-700 dark:text-white"/><input type="text" value={act.recordHolder || ''} onChange={(e) => handleUpdateActivityProp(act.id, 'recordHolder', e.target.value)} onKeyDown={handleRecordKeyDown} placeholder="Holder Name" className="record-input w-32 px-2 py-1 text-xs border border-slate-300 dark:border-slate-600 rounded outline-none focus:ring-2 focus:ring-amber-500 bg-white dark:bg-slate-700 dark:text-white"/></div></td>
                                  {!staffSeeAll && selectedEventId !== 'new' && (
                                    <td className="px-4 py-3">
                                      {!act.id.startsWith('temp-') ? (
                                        <div className="flex flex-wrap gap-1 items-center">
                                          {(assignments[act.id] || []).map(sid => {
                                            const s = staffList.find(st => st.id === sid);
                                            if (!s) return null;
                                            return (
                                              <button key={sid} onClick={() => handleToggleAssignment(act.id, sid)}
                                                title={`${s.first_name} ${s.last_name} — click to remove`}
                                                className="flex items-center gap-0.5 px-2 py-0.5 rounded-full bg-sky-100 dark:bg-sky-900/40 text-sky-700 dark:text-sky-300 text-xs font-semibold hover:bg-red-100 dark:hover:bg-red-900/30 hover:text-red-600 transition-colors">
                                                {s.first_name[0]}{s.last_name[0]} <X size={9}/>
                                              </button>
                                            );
                                          })}
                                          <div className="relative">
                                            <button onClick={() => setOpenAssignDropdown(openAssignDropdown === act.id ? null : act.id)}
                                              className="w-6 h-6 rounded-full bg-slate-200 dark:bg-slate-600 text-slate-500 dark:text-slate-300 text-xs font-bold hover:bg-sky-200 dark:hover:bg-sky-800 transition-colors flex items-center justify-center">
                                              <Plus size={12}/>
                                            </button>
                                            {openAssignDropdown === act.id && (
                                              <div className="absolute left-0 top-7 z-20 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-600 rounded-lg shadow-lg min-w-[160px] py-1">
                                                {staffList.filter(s => !(assignments[act.id] || []).includes(s.id)).map(s => (
                                                  <button key={s.id} onClick={() => { handleToggleAssignment(act.id, s.id); setOpenAssignDropdown(null); }}
                                                    className="w-full text-left px-3 py-1.5 text-xs hover:bg-sky-50 dark:hover:bg-sky-900/30 text-slate-700 dark:text-slate-300">
                                                    {s.first_name} {s.last_name}
                                                  </button>
                                                ))}
                                                {staffList.filter(s => !(assignments[act.id] || []).includes(s.id)).length === 0 && (
                                                  <p className="px-3 py-1.5 text-xs text-slate-400">All staff assigned</p>
                                                )}
                                              </div>
                                            )}
                                          </div>
                                        </div>
                                      ) : <span className="text-xs text-slate-400 italic">Save event first</span>}
                                    </td>
                                  )}
                                  <td className="px-4 py-3 text-right">
                                    <div className="flex items-center justify-end gap-1">
                                      <button title="Attempt settings" onClick={() => setExpandedActivity(expandedActivity === act.id ? null : act.id)} className={`p-1 rounded transition-colors ${expandedActivity === act.id ? 'text-sky-600 bg-sky-50 dark:bg-sky-900/30' : 'text-slate-400 hover:text-sky-600'}`}><Settings size={15}/></button>
                                      <button onClick={() => setModalConfig({ isOpen: true, item: act.id, type: 'activity' })} className="text-red-400 hover:text-red-600 p-1 transition-colors"><Trash2 size={16}/></button>
                                    </div>
                                  </td>
                                </tr>
                                {expandedActivity === act.id ? (
                                  <tr className="bg-sky-50/60 dark:bg-sky-900/10">
                                    <td colSpan={!staffSeeAll && selectedEventId !== 'new' ? 5 : 4} className="px-4 py-3">
                                      <div className="flex flex-wrap gap-4 items-start">
                                        <div className="flex items-center gap-2">
                                          <span className="text-xs font-medium text-slate-600 dark:text-slate-300">Multiple attempts</span>
                                          <button type="button" onClick={() => handleUpdateActivityProp(act.id, 'attemptsEnabled', !act.attemptsEnabled)}
                                            className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${act.attemptsEnabled ? 'bg-sky-500' : 'bg-slate-300 dark:bg-slate-600'}`}>
                                            <span className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${act.attemptsEnabled ? 'translate-x-[18px]' : 'translate-x-[3px]'}`}/>
                                          </button>
                                        </div>
                                        {act.attemptsEnabled && (
                                          <>
                                            <div className="flex items-center gap-2">
                                              <span className="text-xs text-slate-500 dark:text-slate-400">Max</span>
                                              <div className="flex gap-1">
                                                {[2,3,5].map(n => (
                                                  <button key={n} type="button" onClick={() => handleUpdateActivityProp(act.id, 'maxAttempts', n)}
                                                    className={`w-7 h-6 rounded text-xs font-semibold border transition-colors ${act.maxAttempts === n ? 'bg-sky-500 text-white border-sky-500' : 'border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-300 hover:border-sky-400 bg-white dark:bg-slate-700'}`}>
                                                    {n}
                                                  </button>
                                                ))}
                                              </div>
                                            </div>
                                            <div className="flex items-center gap-2">
                                              <span className="text-xs font-medium text-slate-600 dark:text-slate-300">Tie-break</span>
                                              <button type="button" onClick={() => handleUpdateActivityProp(act.id, 'tiebreakEnabled', !act.tiebreakEnabled)}
                                                className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${act.tiebreakEnabled ? 'bg-amber-500' : 'bg-slate-300 dark:bg-slate-600'}`}>
                                                <span className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${act.tiebreakEnabled ? 'translate-x-[18px]' : 'translate-x-[3px]'}`}/>
                                              </button>
                                            </div>
                                          </>
                                        )}
                                        <div className="flex items-center gap-2">
                                          <span className="text-xs text-slate-500 dark:text-slate-400">Unit</span>
                                          <select value={act.unit || 'm'} onChange={e => handleUpdateActivityProp(act.id, 'unit', e.target.value)}
                                            className="text-xs px-2 py-1 border border-slate-300 dark:border-slate-600 rounded bg-white dark:bg-slate-700 dark:text-white outline-none">
                                            <option value="m">m</option>
                                            <option value="cm">cm</option>
                                            <option value="seconds">seconds</option>
                                            <option value="minutes">minutes</option>
                                          </select>
                                        </div>
                                        <div className="flex items-center gap-2">
                                          <span className="text-xs text-slate-500 dark:text-slate-400">Best is</span>
                                          <select value={act.higherIsBetter ? 'higher' : 'lower'} onChange={e => handleUpdateActivityProp(act.id, 'higherIsBetter', e.target.value === 'higher')}
                                            className="text-xs px-2 py-1 border border-slate-300 dark:border-slate-600 rounded bg-white dark:bg-slate-700 dark:text-white outline-none">
                                            <option value="higher">Higher</option>
                                            <option value="lower">Lower</option>
                                          </select>
                                        </div>
                                        {act.attemptsEnabled && (
                                          <span className="text-[11px] text-sky-600 dark:text-sky-400 bg-sky-50 dark:bg-sky-900/30 px-2 py-1 rounded-full">Save event to apply changes</span>
                                        )}
                                      </div>
                                    </td>
                                  </tr>
                                ) : null}
                              </React.Fragment>))}
                            </tbody>
                          </table>
                        </div>
                      </>
                    )}
                  </Card>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

// ==========================================
// 7. TRIAL SETUP MODULE
// ==========================================

const TrialSetupModule = ({ onBack, user, showToast, embedded }) => {
  const [trials, setTrials]           = useState([]);
  const [selectedTrialId, setSelectedTrialId] = useState('new');
  const [isLoading, setIsLoading]     = useState(true);
  const [isSaving, setIsSaving]       = useState(false);
  const [trialName, setTrialName]     = useState('');
  const [trialDate, setTrialDate]     = useState('');
  const [modalConfig, setModalConfig] = useState({ isOpen: false, item: null });

  useEffect(() => {
    const fetchTrials = async () => {
      setIsLoading(true);
      try {
        const { data, error } = await supabase.from('trials').select('*').eq('school_id', user.school_id).order('trial_date', { ascending: false });
        if (error) throw error;
        setTrials(data || []);
      } catch (e) { console.error('Error fetching trials:', e); } finally { setIsLoading(false); }
    };
    fetchTrials();
  }, [user]);

  const handleTrialSelect = (id) => {
    setSelectedTrialId(id);
    if (id === 'new') { setTrialName(''); setTrialDate(''); return; }
    const t = trials.find(t => t.id === id);
    if (t) { setTrialName(t.name); setTrialDate(t.trial_date); }
  };

  const executeDelete = async () => {
    setIsSaving(true);
    try {
      const { error } = await supabase.from('trials').delete().eq('id', modalConfig.item);
      if (error) throw error;
      setModalConfig({ isOpen: false, item: null });
      showToast('Trial deleted successfully.');
      if (!embedded && onBack) onBack();
      else { setSelectedTrialId('new'); setTrialName(''); setTrialDate(''); }
    } catch (e) { showToast('Failed to delete trial.', 'error'); } finally { setIsSaving(false); }
  };

  const handleSaveTrial = async () => {
    if (!trialName || !trialDate) { showToast('Please provide a name and date.', 'error'); return; }
    setIsSaving(true);
    try {
      if (selectedTrialId === 'new') {
        const { error } = await supabase.from('trials').insert({ school_id: user.school_id, name: trialName, trial_date: trialDate });
        if (error) throw error;
      } else {
        const { error } = await supabase.from('trials').update({ name: trialName, trial_date: trialDate }).eq('id', selectedTrialId);
        if (error) throw error;
      }
      showToast('Trial setup saved!');
      if (!embedded && onBack) {
        onBack();
      } else {
        // Re-fetch so the dropdown reflects the newly created/updated trial
        const { data } = await supabase.from('trials').select('*').eq('school_id', user.school_id).order('trial_date', { ascending: false });
        setTrials(data || []);
        if (selectedTrialId === 'new') { setTrialName(''); setTrialDate(''); }
      }
    } catch (e) { showToast('Failed to save trial.', 'error'); } finally { setIsSaving(false); }
  };

  return (
    <div className="space-y-6 max-w-3xl mx-auto">
      <ConfirmModal isOpen={modalConfig.isOpen} title="Delete Trial" message={`Delete "${trialName}" and all associated results? This cannot be undone.`} onConfirm={executeDelete} onCancel={() => setModalConfig({ isOpen: false, item: null })}/>
      {!embedded && (
        <div className="flex items-center justify-between border-b border-slate-200 pb-4">
          <div className="flex items-center gap-4">
            <Button onClick={onBack} variant="secondary" className="!px-3 !py-2"><ArrowLeft size={18}/></Button>
            <div><h2 className="text-xl font-bold text-slate-900">Manage Trials</h2><p className="text-sm text-slate-500">Create buckets for PE assessments and practice data.</p></div>
          </div>
        </div>
      )}
      <Card className="bg-purple-50 border-purple-200">
        <label className="block text-sm font-semibold text-purple-900 mb-2">Select Trial Action</label>
        <div className="relative">
          <select value={selectedTrialId} onChange={(e) => handleTrialSelect(e.target.value)} className="w-full px-3 py-2 border border-slate-300 rounded-lg outline-none bg-white appearance-none pr-8 font-medium text-slate-700">
            <option value="new">✨ Create New Trial Session...</option>
            {trials.length > 0 && <optgroup label="Existing Trials">{trials.map(t => <option key={t.id} value={t.id}>{t.name} ({t.trial_date})</option>)}</optgroup>}
          </select>
          <ChevronDown className="absolute right-2 top-2.5 text-purple-500 pointer-events-none" size={18}/>
        </div>
      </Card>
      <Card>
        <div className="space-y-4">
          <div><label className="block text-sm font-medium text-slate-700 mb-1">Trial Name</label><input type="text" value={trialName} onChange={(e) => setTrialName(e.target.value)} placeholder="e.g., Term 1 PE Assessment" className="w-full px-3 py-2 border border-slate-300 rounded-lg focus:ring-2 focus:ring-purple-500 outline-none"/></div>
          <div><label className="block text-sm font-medium text-slate-700 mb-1">Date</label><input type="date" value={trialDate} onChange={(e) => setTrialDate(e.target.value)} className="w-full px-3 py-2 border border-slate-300 rounded-lg focus:ring-2 focus:ring-purple-500 outline-none"/></div>
          <div className="flex gap-2 pt-4 border-t border-slate-100">
            {selectedTrialId !== 'new' && <Button onClick={() => setModalConfig({ isOpen: true, item: selectedTrialId })} variant="danger" disabled={isSaving}><Trash2 size={18}/></Button>}
            <Button onClick={handleSaveTrial} variant="primary" className="flex-1" disabled={isSaving}>
              {isSaving ? <><Loader2 className="animate-spin" size={18}/> Saving...</> : selectedTrialId === 'new' ? 'Create Trial' : 'Update Trial'}
            </Button>
          </div>
        </div>
      </Card>
    </div>
  );
};

// ==========================================
// 8. STUDENT DIRECTORY MODULE
// FIX: Added showToast prop so DB errors surface to the user
// ==========================================

const StudentDirectoryModule = ({ user, showToast, onNavigateToImport }) => {
  const [tab, setTab]                 = useState('students');
  const [students, setStudents]       = useState([]);
  const [houseColors, setHouseColors] = useState({});
  const [isLoading, setIsLoading]     = useState(true);
  const [searchTerm, setSearchTerm]   = useState('');
  const [sortConfig, setSortConfig]   = useState({ key: 'last_name', direction: 'asc' });
  const [deleteStudentModal, setDeleteStudentModal] = useState({ isOpen: false, id: null, name: '' });
  const [selectedStudentIds, setSelectedStudentIds] = useState(new Set());
  const [bulkDeleteConfirm, setBulkDeleteConfirm] = useState(false);
  const emptyStudentForm = { first_name: '', last_name: '', age_group: 'U12', gender: 'Boys', house: '', class: '' };
  const [addStudentModal, setAddStudentModal] = useState(false);
  const [addStudentForm, setAddStudentForm]   = useState(emptyStudentForm);
  const [editStudentModal, setEditStudentModal] = useState(null); // holds student being edited
  const [editStudentSaving, setEditStudentSaving] = useState(false);
  const [addStudentSaving, setAddStudentSaving] = useState(false);

  // Staff state
  const [staffList, setStaffList]     = useState([]);
  const [staffLoading, setStaffLoading] = useState(false);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteFirst, setInviteFirst] = useState('');
  const [inviteLast, setInviteLast]   = useState('');
  const [inviting, setInviting]       = useState(false);
  const [removeModal, setRemoveModal] = useState({ isOpen: false, id: null, name: '' });
  const [pendingInvite, setPendingInvite] = useState(null);
  const [editingRoleId, setEditingRoleId] = useState(null);

  const fetchStaff = async () => {
    setStaffLoading(true);
    try {
      const { data, error } = await supabase.from('users').select('id, first_name, last_name, email, role').eq('school_id', user.school_id).neq('role', 'super_admin');
      if (error) throw error;
      setStaffList(data || []);
    } catch (e) { showToast('Failed to load staff list', 'error'); } finally { setStaffLoading(false); }
  };

  useEffect(() => { if (tab === 'staff') fetchStaff(); }, [tab]);

  useEffect(() => {
    const fetchData = async () => {
      setIsLoading(true);
      try {
        const { data: stuData, error: stuErr } = await supabase.from('students').select('*').eq('school_id', user.school_id);
        if (stuErr) throw stuErr;
        if (stuData) setStudents(stuData);
        const { data: hcData } = await supabase.from('school_houses').select('*').eq('school_id', user.school_id);
        const map = {};
        (hcData || []).forEach(h => { map[h.house_name] = h.house_color; });
        setHouseColors(map);
      } catch (err) {
        console.error('Error fetching directory:', err);
        if (showToast) showToast('Failed to load student directory.', 'error');
      } finally { setIsLoading(false); }
    };
    fetchData();
  }, [user]);

  const requestSort = (key) => {
    setSortConfig(prev => ({ key, direction: prev.key === key && prev.direction === 'asc' ? 'desc' : 'asc' }));
  };

  const anonymiseStudentResults = async (ids) => {
    // POPIA right-to-erasure: delete all result rows linked to the student
    await Promise.all([
      supabase.from('event_results').delete().in('student_id', ids),
      supabase.from('trial_results').delete().in('student_id', ids),
    ]);
  };

  const handleDeleteStudent = async () => {
    const { id, name } = deleteStudentModal;
    setDeleteStudentModal({ isOpen: false, id: null, name: '' });
    await anonymiseStudentResults([id]);
    const { error } = await supabase.from('students').delete().eq('id', id).eq('school_id', user.school_id);
    if (error) { showToast('Failed to remove student', 'error'); return; }
    setStudents(prev => prev.filter(s => s.id !== id));
    setSelectedStudentIds(prev => { const n = new Set(prev); n.delete(id); return n; });
    showToast(`${name} removed from directory`);
  };

  const handleBulkDeleteStudents = async () => {
    setBulkDeleteConfirm(false);
    const ids = [...selectedStudentIds];
    await anonymiseStudentResults(ids);
    const { error } = await supabase.from('students').delete().in('id', ids).eq('school_id', user.school_id);
    if (error) { showToast('Failed to delete students', 'error'); return; }
    setStudents(prev => prev.filter(s => !selectedStudentIds.has(s.id)));
    setSelectedStudentIds(new Set());
    showToast(`${ids.length} student${ids.length !== 1 ? 's' : ''} removed`);
  };

  const filteredAndSorted = React.useMemo(() => {
    let result = students;
    if (searchTerm) {
      const t = searchTerm.toLowerCase();
      result = result.filter(s => (s.first_name||'').toLowerCase().includes(t) || (s.last_name||'').toLowerCase().includes(t) || (s.class||'').toLowerCase().includes(t));
    }
    return [...result].sort((a, b) => {
      const vA = (a[sortConfig.key]||'').toString().toLowerCase();
      const vB = (b[sortConfig.key]||'').toString().toLowerCase();
      // Use natural sort for class (handles 4.1, 4.2, 4.10 correctly)
      const cmp = vA.localeCompare(vB, undefined, { numeric: true, sensitivity: 'base' });
      if (cmp !== 0) return sortConfig.direction === 'asc' ? cmp : -cmp;
      // Secondary sort: gender (Boys before Girls), then last name
      const gA = (a.gender||'').toLowerCase();
      const gB = (b.gender||'').toLowerCase();
      if (gA !== gB) return gA < gB ? -1 : 1;
      return (a.last_name||'').toLowerCase().localeCompare((b.last_name||'').toLowerCase());
    });
  }, [students, searchTerm, sortConfig]);

  const toggleSelectStudent = (id) => setSelectedStudentIds(prev => {
    const n = new Set(prev);
    n.has(id) ? n.delete(id) : n.add(id);
    return n;
  });

  const allVisibleSelected = filteredAndSorted.length > 0 && filteredAndSorted.every(s => selectedStudentIds.has(s.id));

  const toggleSelectAll = () => {
    if (allVisibleSelected) {
      setSelectedStudentIds(prev => { const n = new Set(prev); filteredAndSorted.forEach(s => n.delete(s.id)); return n; });
    } else {
      setSelectedStudentIds(prev => { const n = new Set(prev); filteredAndSorted.forEach(s => n.add(s.id)); return n; });
    }
  };


  const handleInviteStaff = async () => {
    if (!inviteEmail.trim() || !inviteFirst.trim() || !inviteLast.trim()) {
      showToast('Please fill in all fields', 'error'); return;
    }
    setInviting(true);
    try {
      const tempPassword = Math.random().toString(36).slice(-10) + 'Aa1!';
      const { error } = await supabase.rpc('create_staff_user', {
        p_email:      inviteEmail.trim(),
        p_password:   tempPassword,
        p_first_name: inviteFirst.trim(),
        p_last_name:  inviteLast.trim(),
        p_school_id:  user.school_id,
        p_role:       'staff',
      });
      if (error) throw error;
      setPendingInvite({ name: inviteFirst.trim(), email: inviteEmail.trim(), password: tempPassword });
      setInviteEmail(''); setInviteFirst(''); setInviteLast('');
      fetchStaff();
    } catch (e) {
      showToast(e.message || 'Invite failed', 'error');
    } finally { setInviting(false); }
  };

  const handleRoleChange = async (staffId, newRole) => {
    const { error } = await supabase.from('users').update({ role: newRole }).eq('id', staffId).eq('school_id', user.school_id);
    if (error) { showToast('Failed to update role', 'error'); return; }
    setEditingRoleId(null);
    showToast('Role updated');
    fetchStaff();
  };

  const handleAddStudent = async () => {
    const { first_name, last_name, age_group, gender, house, class: cls } = addStudentForm;
    if (!first_name.trim() || !last_name.trim()) { showToast('First and last name are required', 'error'); return; }
    if (!age_group) { showToast('Age group is required', 'error'); return; }
    setAddStudentSaving(true);
    const { data, error } = await supabase.from('students').insert({
      school_id: user.school_id,
      first_name: first_name.trim(),
      last_name:  last_name.trim(),
      age_group,
      gender,
      house:  house.trim() || 'Unassigned',
      class:  cls.trim(),
    }).select().single();
    setAddStudentSaving(false);
    if (error) { showToast('Failed to add student: ' + error.message, 'error'); return; }
    setStudents(prev => [...prev, data]);
    setAddStudentModal(false);
    setAddStudentForm(emptyStudentForm);
    showToast(`${first_name} ${last_name} added`);
  };

  const handleEditStudent = async () => {
    if (!editStudentModal) return;
    const { id, first_name, last_name, age_group, gender, house, class: cls } = editStudentModal;
    if (!first_name.trim() || !last_name.trim()) { showToast('First and last name are required', 'error'); return; }
    setEditStudentSaving(true);
    const { error } = await supabase.from('students').update({
      first_name: first_name.trim(), last_name: last_name.trim(),
      age_group, gender, house: house.trim() || 'Unassigned', class: cls.trim(),
    }).eq('id', id).eq('school_id', user.school_id);
    setEditStudentSaving(false);
    if (error) { showToast('Failed to update student: ' + error.message, 'error'); return; }
    setStudents(prev => prev.map(s => s.id === id ? { ...s, first_name: first_name.trim(), last_name: last_name.trim(), age_group, gender, house: house.trim() || 'Unassigned', class: cls.trim() } : s));
    setEditStudentModal(null);
    showToast(`${first_name} ${last_name} updated`);
  };

  const handleRemoveStaff = async () => {
    const { id: staffId, name } = removeModal;
    setRemoveModal({ isOpen: false, id: null, name: '' });
    // Null out recorded_by references so the FK constraint doesn't block the delete
    await supabase.from('event_results').update({ recorded_by: null }).eq('recorded_by', staffId);
    const { error } = await supabase.from('users').delete().eq('id', staffId).eq('school_id', user.school_id);
    if (error) { showToast('Failed to remove staff member', 'error'); return; }
    showToast(`${name} removed`);
    fetchStaff();
  };

  return (
    <div className="space-y-6">
      <ConfirmModal isOpen={removeModal.isOpen} title="Remove Staff Member" message={`Remove ${removeModal.name} from your school?\n\nNote: their login account remains active in the system — only their school access is revoked. Contact your Supabase admin to fully delete the account if needed.`} confirmText="Remove" onConfirm={handleRemoveStaff} onCancel={() => setRemoveModal({ isOpen: false, id: null, name: '' })}/>
      <ConfirmModal isOpen={deleteStudentModal.isOpen} title="Remove Student" message={`Permanently remove ${deleteStudentModal.name} from the directory?\n\nThis will also delete all their event results and trial results. This action cannot be undone.`} confirmText="Remove" onConfirm={handleDeleteStudent} onCancel={() => setDeleteStudentModal({ isOpen: false, id: null, name: '' })}/>
      <ConfirmModal isOpen={bulkDeleteConfirm} title={`Remove ${selectedStudentIds.size} student${selectedStudentIds.size !== 1 ? 's' : ''}?`} message={`This will permanently remove ${selectedStudentIds.size} student${selectedStudentIds.size !== 1 ? 's' : ''} from the directory, along with all their event results and trial results. This action cannot be undone.`} confirmText="Delete all" onConfirm={handleBulkDeleteStudents} onCancel={() => setBulkDeleteConfirm(false)}/>

      {/* ── ADD STUDENT MODAL ── */}
      {addStudentModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-slate-800 rounded-2xl shadow-xl w-full max-w-md">
            <div className="px-6 pt-6 pb-4 border-b border-slate-100 dark:border-slate-700 flex items-center justify-between">
              <h3 className="font-bold text-slate-900 dark:text-white">Add Student</h3>
              <button onClick={() => setAddStudentModal(false)} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-400"><X size={18}/></button>
            </div>
            <div className="p-6 space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">First Name <span className="text-red-400">*</span></label>
                  <input value={addStudentForm.first_name} onChange={e => setAddStudentForm(f => ({ ...f, first_name: e.target.value }))} placeholder="e.g. James" className="w-full border border-slate-200 dark:border-slate-600 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400 dark:bg-slate-700 dark:text-white"/>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">Last Name <span className="text-red-400">*</span></label>
                  <input value={addStudentForm.last_name} onChange={e => setAddStudentForm(f => ({ ...f, last_name: e.target.value }))} placeholder="e.g. Smith" className="w-full border border-slate-200 dark:border-slate-600 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400 dark:bg-slate-700 dark:text-white"/>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">Age Group</label>
                  <select value={addStudentForm.age_group} onChange={e => setAddStudentForm(f => ({ ...f, age_group: e.target.value }))} className="w-full border border-slate-200 dark:border-slate-600 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400 dark:bg-slate-700 dark:text-white">
                    {['U10','U11','U12','U13','U14','U15','U16','U17','U18','U19','Open'].map(a => <option key={a} value={a}>{a}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">Gender</label>
                  <select value={addStudentForm.gender} onChange={e => setAddStudentForm(f => ({ ...f, gender: e.target.value }))} className="w-full border border-slate-200 dark:border-slate-600 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400 dark:bg-slate-700 dark:text-white">
                    <option value="Boys">Boys</option>
                    <option value="Girls">Girls</option>
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">House</label>
                  <input value={addStudentForm.house} onChange={e => setAddStudentForm(f => ({ ...f, house: e.target.value }))} placeholder="e.g. Protea" list="house-suggestions" className="w-full border border-slate-200 dark:border-slate-600 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400 dark:bg-slate-700 dark:text-white"/>
                  <datalist id="house-suggestions">{Object.keys(houseColors).map(h => <option key={h} value={h}/>)}</datalist>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">Class</label>
                  <input value={addStudentForm.class} onChange={e => setAddStudentForm(f => ({ ...f, class: e.target.value }))} placeholder="e.g. 6.2" className="w-full border border-slate-200 dark:border-slate-600 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400 dark:bg-slate-700 dark:text-white"/>
                </div>
              </div>
            </div>
            <div className="px-6 pb-6 flex justify-end gap-3">
              <button onClick={() => setAddStudentModal(false)} className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-600 text-sm font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors">Cancel</button>
              <Button onClick={handleAddStudent} disabled={addStudentSaving} variant="primary">
                {addStudentSaving ? <Loader2 size={15} className="animate-spin"/> : <Plus size={15}/>} Add Student
              </Button>
            </div>
          </div>
        </div>
      )}
      {/* ── EDIT STUDENT MODAL ── */}
      {editStudentModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-slate-800 rounded-2xl shadow-xl w-full max-w-md">
            <div className="px-6 pt-6 pb-4 border-b border-slate-100 dark:border-slate-700 flex items-center justify-between">
              <h3 className="font-bold text-slate-900 dark:text-white">Edit Student</h3>
              <button onClick={() => setEditStudentModal(null)} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-400"><X size={18}/></button>
            </div>
            <div className="p-6 space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">First Name <span className="text-red-400">*</span></label>
                  <input value={editStudentModal.first_name} onChange={e => setEditStudentModal(f => ({ ...f, first_name: e.target.value }))} className="w-full border border-slate-200 dark:border-slate-600 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400 dark:bg-slate-700 dark:text-white"/>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">Last Name <span className="text-red-400">*</span></label>
                  <input value={editStudentModal.last_name} onChange={e => setEditStudentModal(f => ({ ...f, last_name: e.target.value }))} className="w-full border border-slate-200 dark:border-slate-600 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400 dark:bg-slate-700 dark:text-white"/>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">Age Group</label>
                  <select value={editStudentModal.age_group} onChange={e => setEditStudentModal(f => ({ ...f, age_group: e.target.value }))} className="w-full border border-slate-200 dark:border-slate-600 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400 dark:bg-slate-700 dark:text-white">
                    {[...new Set([editStudentModal.age_group, 'U10','U11','U12','U13','U14','U15','U16','U17','U18','U19','Open'].filter(Boolean))].map(a => <option key={a} value={a}>{a}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">Gender</label>
                  <select value={editStudentModal.gender} onChange={e => setEditStudentModal(f => ({ ...f, gender: e.target.value }))} className="w-full border border-slate-200 dark:border-slate-600 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400 dark:bg-slate-700 dark:text-white">
                    <option value="Boys">Boys</option>
                    <option value="Girls">Girls</option>
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">House</label>
                  <input value={editStudentModal.house} onChange={e => setEditStudentModal(f => ({ ...f, house: e.target.value }))} list="house-suggestions-edit" className="w-full border border-slate-200 dark:border-slate-600 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400 dark:bg-slate-700 dark:text-white"/>
                  <datalist id="house-suggestions-edit">{Object.keys(houseColors).map(h => <option key={h} value={h}/>)}</datalist>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">Class</label>
                  <input value={editStudentModal.class} onChange={e => setEditStudentModal(f => ({ ...f, class: e.target.value }))} className="w-full border border-slate-200 dark:border-slate-600 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400 dark:bg-slate-700 dark:text-white"/>
                </div>
              </div>
            </div>
            <div className="px-6 pb-6 flex justify-end gap-3">
              <button onClick={() => setEditStudentModal(null)} className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-600 text-sm font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors">Cancel</button>
              <Button onClick={handleEditStudent} disabled={editStudentSaving} variant="primary">
                {editStudentSaving ? <Loader2 size={15} className="animate-spin"/> : <Edit size={15}/>} Save Changes
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Header + tabs */}
      <div className="border-b border-slate-200 dark:border-slate-700">
        <div className="flex items-center justify-between pb-0">
          <div className="pb-4">
            <h1 className="text-2xl font-bold text-slate-900 dark:text-white">Directory</h1>
            <p className="text-slate-500 dark:text-slate-400 text-sm">Manage students and staff accounts</p>
          </div>
          {tab === 'students' && (
            <div className="flex items-center gap-2 pb-4">
              <div className="relative w-full md:w-64">
                <Search className="absolute left-3 top-2.5 text-slate-400" size={18}/>
                <input type="text" placeholder="Search names or class..." value={searchTerm} onChange={(e) => setSearchTerm(e.target.value)} className="w-full pl-10 pr-4 py-2 border border-slate-300 rounded-lg outline-none focus:ring-2 focus:ring-sky-400"/>
              </div>
              <button onClick={() => { setAddStudentForm(emptyStudentForm); setAddStudentModal(true); }} className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-300 text-sm font-semibold text-slate-600 hover:bg-sky-50 hover:border-sky-300 hover:text-sky-600 transition-colors whitespace-nowrap">
                <Plus size={15}/> Add student
              </button>
              {onNavigateToImport && (
                <button onClick={onNavigateToImport} className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-300 text-sm font-semibold text-slate-600 hover:bg-sky-50 hover:border-sky-300 hover:text-sky-600 transition-colors whitespace-nowrap">
                  <UploadCloud size={15}/> Import
                </button>
              )}
            </div>
          )}
        </div>
        <div className="flex gap-1 -mb-px">
          {[['students', `Students (${students.length})`], ['staff', 'Staff & Accounts']].map(([id, label]) => (
            <button key={id} onClick={() => setTab(id)}
              className={`px-4 py-2.5 text-sm font-semibold border-b-2 transition-colors ${tab === id ? 'border-sky-500 text-sky-600 dark:text-sky-400' : 'border-transparent text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'}`}>
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* ── STUDENTS TAB ── */}
      {tab === 'students' && selectedStudentIds.size > 0 && (
        <div className="flex items-center gap-3 px-4 py-2.5 bg-sky-50 dark:bg-sky-900/20 border border-sky-200 dark:border-sky-700 rounded-xl">
          <span className="text-sm font-medium text-sky-700 dark:text-sky-300">{selectedStudentIds.size} selected</span>
          <button onClick={() => setSelectedStudentIds(new Set())} className="text-xs text-sky-500 hover:text-sky-700 dark:hover:text-sky-300 underline">Clear</button>
          <button onClick={() => setBulkDeleteConfirm(true)} className="ml-auto flex items-center gap-2 px-3 py-1.5 bg-red-600 hover:bg-red-700 text-white text-sm font-medium rounded-lg transition-colors"><Trash2 size={14}/> Delete {selectedStudentIds.size} student{selectedStudentIds.size !== 1 ? 's' : ''}</button>
        </div>
      )}
      {tab === 'students' && (
        <Card className="!p-0 overflow-hidden">
          {isLoading ? (
            <div className="py-12 flex justify-center"><Loader2 className="animate-spin text-slate-400" size={24}/></div>
          ) : filteredAndSorted.length === 0 ? (
            <p className="text-center py-12 text-slate-500">No students found. Import a class list first.</p>
          ) : (
            <>
              {/* Mobile card list */}
              <div className="md:hidden divide-y divide-slate-100 dark:divide-slate-700">
                {filteredAndSorted.map(student => (
                  <div key={student.id} className={`flex items-center gap-3 px-4 py-3 ${selectedStudentIds.has(student.id) ? 'bg-sky-50/60 dark:bg-sky-900/10' : ''}`}>
                    <input type="checkbox" checked={selectedStudentIds.has(student.id)} onChange={() => toggleSelectStudent(student.id)} className="rounded border-slate-300 text-sky-500 focus:ring-sky-400 cursor-pointer flex-shrink-0"/>
                    <div className={`w-2 h-2 rounded-full flex-shrink-0 mt-0.5 ${getHouseColor(student.house, houseColors)}`}/>
                    <div className="flex-1 min-w-0">
                      <p className="font-semibold text-slate-900 dark:text-white text-sm">{student.last_name}, {student.first_name}</p>
                      <p className="text-xs text-slate-400 dark:text-slate-500 mt-0.5">{student.class} · {student.age_group} · {student.gender} · {student.house || 'Unassigned'}</p>
                    </div>
                    <button onClick={() => setEditStudentModal({ ...student })} className="p-1.5 text-slate-300 hover:text-sky-500 transition-colors" title="Edit student"><Edit size={14}/></button>
                    <button onClick={() => setDeleteStudentModal({ isOpen: true, id: student.id, name: `${student.first_name} ${student.last_name}` })} className="p-1.5 text-slate-300 hover:text-red-500 transition-colors" title="Remove student"><Trash2 size={14}/></button>
                  </div>
                ))}
              </div>
              {/* Desktop table */}
              <div className="hidden md:block overflow-x-auto max-h-[600px] overflow-y-auto">
                <table className="w-full text-sm text-left relative">
                  <thead className="bg-slate-100 dark:bg-slate-700/60 text-slate-600 dark:text-slate-300 border-b border-slate-200 dark:border-slate-600 sticky top-0 z-10 shadow-sm">
                    <tr><th className="px-4 py-3 w-10"><input type="checkbox" checked={allVisibleSelected} onChange={toggleSelectAll} className="rounded border-slate-300 text-sky-500 focus:ring-sky-400 cursor-pointer"/></th><SortableHeader label="Last Name" sortKey="last_name" sortConfig={sortConfig} onSort={requestSort}/><SortableHeader label="First Name" sortKey="first_name" sortConfig={sortConfig} onSort={requestSort}/><SortableHeader label="Class" sortKey="class" sortConfig={sortConfig} onSort={requestSort}/><SortableHeader label="Age Group" sortKey="age_group" sortConfig={sortConfig} onSort={requestSort}/><SortableHeader label="Gender" sortKey="gender" sortConfig={sortConfig} onSort={requestSort}/><SortableHeader label="House" sortKey="house" sortConfig={sortConfig} onSort={requestSort}/><th className="px-4 py-3 w-12"></th></tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-700">
                    {filteredAndSorted.map((student, index) => {
                      let showSep = false, sepLabel = '';
                      if (index > 0 && !['last_name','first_name'].includes(sortConfig.key)) {
                        if (student[sortConfig.key] !== filteredAndSorted[index - 1][sortConfig.key]) { showSep = true; sepLabel = student[sortConfig.key]; }
                      }
                      if (index === 0 && !['last_name','first_name'].includes(sortConfig.key)) { showSep = true; sepLabel = student[sortConfig.key]; }
                      return (
                        <React.Fragment key={student.id}>
                          {showSep && <tr className="bg-slate-100/80 dark:bg-slate-700/40"><td colSpan="7" className="px-4 py-1.5 font-bold text-slate-700 dark:text-slate-300 text-xs uppercase tracking-wider border-y border-slate-200 dark:border-slate-600">{sortConfig.key.replace('_',' ')}: {sepLabel || 'Unassigned'}</td></tr>}
                          <tr className={`hover:bg-slate-50 dark:hover:bg-slate-700/30 transition-colors group ${selectedStudentIds.has(student.id) ? 'bg-sky-50/60 dark:bg-sky-900/10' : ''}`}>
                            <td className="px-4 py-3"><input type="checkbox" checked={selectedStudentIds.has(student.id)} onChange={() => toggleSelectStudent(student.id)} className="rounded border-slate-300 text-sky-500 focus:ring-sky-400 cursor-pointer"/></td>
                            <td className="px-4 py-3 font-medium text-slate-900 dark:text-white">{student.last_name}</td>
                            <td className="px-4 py-3 text-slate-700 dark:text-slate-300">{student.first_name}</td>
                            <td className="px-4 py-3 text-slate-600 dark:text-slate-400 font-medium">{student.class}</td>
                            <td className="px-4 py-3 text-slate-600 dark:text-slate-400">{student.age_group}</td>
                            <td className="px-4 py-3 text-slate-600 dark:text-slate-400">{student.gender}</td>
                            <td className="px-4 py-3 text-slate-500 dark:text-slate-400"><span className={`inline-block w-2 h-2 rounded-full mr-2 ${getHouseColor(student.house, houseColors)}`}></span>{student.house || 'Unassigned'}</td>
                            <td className="px-4 py-3 text-right">
                              <div className="flex items-center justify-end gap-1 opacity-0 group-hover:opacity-100 transition-all">
                                <button onClick={() => setEditStudentModal({ ...student })} className="p-1 text-slate-300 hover:text-sky-500 transition-colors" title="Edit student"><Edit size={14}/></button>
                                <button onClick={() => setDeleteStudentModal({ isOpen: true, id: student.id, name: `${student.first_name} ${student.last_name}` })} className="p-1 text-slate-300 hover:text-red-500 transition-colors" title="Remove student"><Trash2 size={14}/></button>
                              </div>
                            </td>
                          </tr>
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </Card>
      )}

      {/* ── STAFF TAB ── */}
      {tab === 'staff' && (
        <div className="space-y-6">
          {/* Invite form */}
          <Card>
            <h3 className="font-bold text-slate-900 dark:text-white mb-1 flex items-center gap-2"><UserPlus size={18} className="text-sky-500"/> Add Staff Member</h3>
            <p className="text-sm text-slate-500 dark:text-slate-400 mb-3">
              Creates a login account. A temporary password will be shown — share it with the staff member directly.
            </p>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div>
                <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">First Name</label>
                <input value={inviteFirst} onChange={e => setInviteFirst(e.target.value)} placeholder="Jane"
                  className="w-full border border-slate-200 dark:border-slate-600 dark:bg-slate-700 dark:text-white rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400"/>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">Last Name</label>
                <input value={inviteLast} onChange={e => setInviteLast(e.target.value)} placeholder="Smith"
                  className="w-full border border-slate-200 dark:border-slate-600 dark:bg-slate-700 dark:text-white rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400"/>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">Email Address</label>
                <input type="email" value={inviteEmail} onChange={e => setInviteEmail(e.target.value)} placeholder="jane@school.edu"
                  className="w-full border border-slate-200 dark:border-slate-600 dark:bg-slate-700 dark:text-white rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400"/>
              </div>
            </div>
            <div className="mt-4">
              <Button onClick={handleInviteStaff} disabled={inviting}>
                {inviting ? <Loader2 size={16} className="animate-spin"/> : <UserPlus size={16}/>}
                {inviting ? 'Adding...' : 'Add Staff Member'}
              </Button>
            </div>
            {pendingInvite && (
              <div className="mt-4 p-4 bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-800 rounded-xl space-y-2">
                <p className="font-bold text-emerald-800 dark:text-emerald-300 text-sm">Account created for {pendingInvite.name}!</p>
                <p className="text-xs text-emerald-700 dark:text-emerald-400">Share these details with them. They can change their password after first login.</p>
                <div className="flex gap-2 items-center bg-white dark:bg-slate-800 border border-emerald-200 dark:border-emerald-700 rounded-xl p-3">
                  <div className="flex-1 min-w-0">
                    <p className="text-xs text-slate-500 dark:text-slate-400">Email</p>
                    <p className="text-sm font-medium text-slate-800 dark:text-slate-200 truncate">{pendingInvite.email}</p>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">Temporary Password</p>
                    <p className="font-mono font-bold text-slate-900 dark:text-white text-sm">{pendingInvite.password}</p>
                  </div>
                  <button onClick={() => { navigator.clipboard.writeText(`Email: ${pendingInvite.email}\nPassword: ${pendingInvite.password}`); showToast('Copied!'); }}
                    className="px-3 py-2 bg-emerald-500 hover:bg-emerald-600 text-white text-xs font-bold rounded-xl transition-colors shrink-0">
                    Copy
                  </button>
                </div>
                <button onClick={() => setPendingInvite(null)} className="text-xs text-slate-400 hover:text-slate-600 underline">Dismiss</button>
              </div>
            )}
          </Card>

          {/* Staff list */}
          <Card className="!p-0 overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-100 dark:border-slate-700 flex items-center justify-between">
              <h3 className="font-bold text-slate-900 dark:text-white">Your School's Accounts</h3>
              {staffLoading && <Loader2 size={16} className="animate-spin text-slate-400"/>}
            </div>
            <div className="divide-y divide-slate-100 dark:divide-slate-700">
              {staffList.length === 0 && !staffLoading ? (
                <p className="px-6 py-8 text-center text-slate-400 text-sm">No staff accounts yet — add one above.</p>
              ) : staffList.map(s => (
                <div key={s.id} className="flex items-center gap-4 px-6 py-4 hover:bg-slate-50 dark:hover:bg-slate-700/30 transition-colors">
                  <div className="w-9 h-9 rounded-full bg-sky-100 dark:bg-sky-900/40 flex items-center justify-center text-sky-600 dark:text-sky-400 font-bold text-sm flex-shrink-0">
                    {(s.first_name || '?')[0].toUpperCase()}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="font-semibold text-slate-900 dark:text-white text-sm">{s.first_name} {s.last_name}</p>
                    <p className="text-xs text-slate-400 truncate">{s.email}</p>
                  </div>
                  {editingRoleId === s.id ? (
                    <select autoFocus value={s.role} onChange={e => handleRoleChange(s.id, e.target.value)} onBlur={() => setEditingRoleId(null)}
                      className="text-xs border border-sky-300 dark:border-sky-600 rounded-lg px-2 py-1.5 outline-none ring-2 ring-sky-400 bg-white dark:bg-slate-700 dark:text-white font-semibold cursor-pointer">
                      <option value="staff">staff</option>
                      <option value="organiser">organiser</option>
                    </select>
                  ) : (
                    <div className="flex items-center gap-1 group/role">
                      <Badge color={s.role === 'organiser' ? 'blue' : 'slate'}>{s.role}</Badge>
                      {s.id !== user.id && (
                        <button onClick={() => setEditingRoleId(s.id)}
                          className="p-1 text-slate-300 hover:text-slate-500 dark:hover:text-slate-300 opacity-0 group-hover/role:opacity-100 transition-opacity" title="Change role">
                          <Edit size={12}/>
                        </button>
                      )}
                    </div>
                  )}
                  {s.id !== user.id && (
                    <button onClick={() => setRemoveModal({ isOpen: true, id: s.id, name: `${s.first_name} ${s.last_name}` })}
                      className="p-1.5 rounded-lg text-slate-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors">
                      <UserMinus size={16}/>
                    </button>
                  )}
                </div>
              ))}
            </div>
          </Card>
        </div>
      )}
    </div>
  );
};

// ==========================================
// 9. ORGANISER LIVE STANDINGS
// FIX: Uses shared calculateStandings() instead of duplicating the logic
// ==========================================

// ==========================================
// TROPHIES — winners worked out from the live results
// ==========================================
// kind: lj | hj | sp | sprint (championship heat) | md | ludorum (U13 points) | spirit (judged) | house
// age: the event's age group; only: limit to students of this age group inside a combined event (U13s in U14 Open)
const TROPHY_LISTS = {
  '771fea41-67f0-4987-93e8-dcba47977c64': [
    { no: '1',  name: 'Marijke Bester Cup',        g: 'Girls', age: 'U10', kind: 'lj' },
    { no: '2',  name: 'Michael Upham Cup',         g: 'Boys',  age: 'U10', kind: 'lj' },
    { no: '3',  name: 'Lisa Airth Cup',            g: 'Girls', age: 'U10', kind: 'hj' },
    { no: '4',  name: 'Christopher Kleu Cup',      g: 'Boys',  age: 'U10', kind: 'hj' },
    { no: '5',  name: 'Earls Cup',                 g: 'Girls', age: 'U10', kind: 'sprint', label: '80m Championship' },
    { no: '6',  name: 'Michael Rousseau Trophy',   g: 'Boys',  age: 'U10', kind: 'sprint', label: '80m Championship' },
    { no: '7',  name: 'Windrum Cup',               g: 'Girls', age: 'U10', kind: 'md', label: '1200m Championship' },
    { no: '8',  name: 'Zwick Cup',                 g: 'Boys',  age: 'U10', kind: 'md', label: '1200m Championship' },
    { no: '9',  name: 'McDonalds Cup',             g: 'Girls', age: 'U11', kind: 'lj' },
    { no: '10', name: 'John Upham Cup',            g: 'Boys',  age: 'U11', kind: 'lj' },
    { no: '11', name: 'Pittaway Cup',              g: 'Girls', age: 'U11', kind: 'hj' },
    { no: '12', name: 'Adrian Fields Cup',         g: 'Boys',  age: 'U11', kind: 'hj' },
    { no: '13', name: 'New Trophy',                g: 'Girls', age: 'U11', kind: 'sp' },
    { no: '14', name: 'New Trophy',                g: 'Boys',  age: 'U11', kind: 'sp' },
    { no: '15', name: 'The Mc Ewan Trophy',        g: 'Girls', age: 'U11', kind: 'sprint', label: '100m Championship' },
    { no: '16', name: 'Garth Taljaard Cup',        g: 'Boys',  age: 'U11', kind: 'sprint', label: '100m Championship' },
    { no: '17', name: 'Chrissie Brawn Cup',        g: 'Girls', age: 'U11', kind: 'md', label: '1200m Championship' },
    { no: '18', name: 'Aspeling Trophy',           g: 'Boys',  age: 'U11', kind: 'md', label: '1200m Championship' },
    { no: '19', name: 'Marian Jordaan Cup',        g: 'Girls', age: 'U12', kind: 'lj' },
    { no: '20', name: 'Sigi Howes',                g: 'Boys',  age: 'U12', kind: 'lj' },
    { no: '21', name: 'Orianne Wallace Cup',       g: 'Girls', age: 'U12', kind: 'hj' },
    { no: '22', name: 'Michael Madison Cup',       g: 'Boys',  age: 'U12', kind: 'hj' },
    { no: '23', name: 'Sam Brand Trophy',          g: 'Girls', age: 'U12', kind: 'sp' },
    { no: '24', name: 'The Romyn Cup',             g: 'Boys',  age: 'U12', kind: 'sp' },
    { no: '25', name: 'The Vink Cup',              g: 'Girls', age: 'U12', kind: 'sprint', label: '100m Championship' },
    { no: '26', name: 'Rose Kain Cup',             g: 'Boys',  age: 'U12', kind: 'sprint', label: '100m Championship' },
    { no: '27', name: 'Windrum Cup',               g: 'Girls', age: 'U12', kind: 'md', label: '1200m Championship' },
    { no: '28', name: 'Herbert Cup',               g: 'Boys',  age: 'U12', kind: 'md', label: '1200m Championship' },
    { no: '29', name: 'Ursula Swart Cup',          g: 'Girls', age: 'U14', only: 'U13', kind: 'lj' },
    { no: 'U14', name: 'SV Award',                 g: 'Girls', age: 'U14', only: 'U14', kind: 'lj' },
    { no: '30', name: 'Kevin Harrison Cup',        g: 'Boys',  age: 'U14', only: 'U13', kind: 'lj' },
    { no: 'U14', name: 'SV Award',                 g: 'Boys',  age: 'U14', only: 'U14', kind: 'lj' },
    { no: '31', name: 'Katie-Rose Powell Cup',     g: 'Girls', age: 'U14', only: 'U13', kind: 'hj' },
    { no: 'U14', name: 'SV Award',                 g: 'Girls', age: 'U14', only: 'U14', kind: 'hj' },
    { no: '32', name: 'Burford Cup',               g: 'Boys',  age: 'U14', only: 'U13', kind: 'hj' },
    { no: 'U14', name: 'SV Award',                 g: 'Boys',  age: 'U14', only: 'U14', kind: 'hj' },
    { no: '33', name: 'Kelly Cup',                 g: 'Girls', age: 'U14', only: 'U13', kind: 'sp' },
    { no: 'U14', name: 'SV Award',                 g: 'Girls', age: 'U14', only: 'U14', kind: 'sp' },
    { no: '34', name: 'Eric Nathan Cup',           g: 'Boys',  age: 'U14', only: 'U13', kind: 'sp' },
    { no: 'U14', name: 'SV Award',                 g: 'Boys',  age: 'U14', only: 'U14', kind: 'sp' },
    { no: '35', name: 'Walker Cup',                g: 'Girls', age: 'U14', only: 'U13', kind: 'sprint', label: '100m Championship' },
    { no: 'U14', name: 'SV Award',                 g: 'Girls', age: 'U14', only: 'U14', kind: 'sprint', label: '100m Championship' },
    { no: '36', name: 'Luca Liebenberg Cup',       g: 'Boys',  age: 'U14', only: 'U13', kind: 'sprint', label: '100m Championship' },
    { no: 'U14', name: 'SV Award',                 g: 'Boys',  age: 'U14', only: 'U14', kind: 'sprint', label: '100m Championship' },
    { no: '37', name: 'Du Plessis',                g: 'Girls', age: 'U14', only: 'U13', kind: 'md', label: '1500m Championship' },
    { no: 'U14', name: 'SV Award',                 g: 'Girls', age: 'U14', only: 'U14', kind: 'md', label: '1500m Championship' },
    { no: '38', name: 'Brandon Keeling Cup',       g: 'Boys',  age: 'U14', only: 'U13', kind: 'md', label: '1500m Championship' },
    { no: 'U14', name: 'SV Award',                 g: 'Boys',  age: 'U14', only: 'U14', kind: 'md', label: '1500m Championship' },
    { no: '39', name: 'Wade Trophy',               g: 'Girls', only: 'U13', kind: 'ludorum', label: 'Victrix Ludorum (U13 only)' },
    { no: '40', name: 'The Peterson Cup',          g: 'Boys',  only: 'U13', kind: 'ludorum', label: 'Victor Ludorum (U13 only)' },
    { no: '41', name: 'Paula Dollman Trophy',      kind: 'spirit', label: 'Team Spirit' },
    { no: '42', name: 'Cock House Cup',            kind: 'house', label: 'Winning House' },
  ],
};
const TROPHY_KIND_LABEL = { lj: 'Long Jump', hj: 'High Jump', sp: 'Shot Put', sprint: 'Sprint Championship', md: 'Middle Distance Championship' };
const trophyKindOf = ea => {
  if (isRelayEaOf(ea)) return 'relay';
  const n = ea.name || '';
  if (/long\s*jump/i.test(n)) return 'lj';
  if (/high\s*jump/i.test(n)) return 'hj';
  if (/shot/i.test(n)) return 'sp';
  if (ea.activity_type === 'long_distance' || /\b(600|800|1000|1200|1500)\s*m?\b|middle|distance/i.test(n)) return 'md';
  if (isTrackEaOf(ea)) return 'sprint';
  return 'other';
};
const genderKey = g => /^(g|f)/i.test(String(g || '').trim()) ? 'Girls' : 'Boys';
const stuOf = r => (Array.isArray(r.students) ? r.students[0] : r.students) || {};

const TrophiesModule = ({ user, showToast }) => {
  const [events, setEvents] = useState([]);
  const [selectedEventId, setSelectedEventId] = useState('');
  const [activities, setActivities] = useState([]);
  const [results, setResults] = useState([]);
  const [houseColors, setHouseColors] = useState({});
  const [isLoading, setIsLoading] = useState(true);
  const [loadedAt, setLoadedAt] = useState(null);
  const spiritKey = `sdp-team-spirit-${selectedEventId}`;
  const [spirit, setSpirit] = useState('');
  const list = TROPHY_LISTS[user.school_id] || [];

  useEffect(() => {
    (async () => {
      try {
        const { data: hcData } = await supabase.from('school_houses').select('*').eq('school_id', user.school_id);
        const map = {}; (hcData || []).forEach(h => { map[h.house_name] = h.house_color; }); setHouseColors(map);
        const { data } = await supabase.from('events').select('id, name, event_date').eq('school_id', user.school_id).order('created_at', { ascending: false });
        setEvents(data || []);
        if (data?.length) setSelectedEventId(data[0].id); else setIsLoading(false);
      } catch (e) { console.error(e); showToast('Failed to load events', 'error'); setIsLoading(false); }
    })();
  }, [user]);

  const load = useCallback(async () => {
    if (!selectedEventId) return;
    setIsLoading(true);
    try {
      const { data: acts } = await supabase.from('event_activities').select('id, name, activity_type, age_group, gender, unit, higher_is_better').eq('event_id', selectedEventId);
      const { data: res } = acts?.length
        ? await fetchAllRows('event_results', '*, students(*)', ['event_activity_id', 'student_id'], q => q.in('event_activity_id', acts.map(a => a.id)))
        : { data: [] };
      setActivities(acts || []);
      setResults(res || []);
      setLoadedAt(new Date());
    } catch (e) { console.error(e); showToast('Failed to load results', 'error'); }
    finally { setIsLoading(false); }
  }, [selectedEventId]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { try { setSpirit(localStorage.getItem(spiritKey) || ''); } catch (e) { setSpirit(''); } }, [spiritKey]);

  // Points for every result (same calculation as Live Standings), for the house cup and the Ludorum
  const scored = React.useMemo(() => {
    const copy = results.map(r => ({ ...r }));
    const standings = calculateStandings(copy, activities, houseColors);
    return { rows: copy, standings };
  }, [results, activities, houseColors]);

  // normAg lowercases ("u14"), so compare lowercase
  const agIs = (ag, want) => normAg(ag) === String(want || '').toLowerCase();
  const findEvent = t => activities.filter(ea => trophyKindOf(ea) === t.kind && agIs(ea.age_group, t.age) && genderKey(ea.gender) === t.g);

  // Winner(s) of one event: place 1 by the scoring rules. U13 cups: the best U13 in the combined event.
  // SV Award (only U14): the outright winner of the event, and only if that winner is a U14.
  // Sprints use the championship heat (heat 1).
  const eventWinners = t => {
    const eas = findEvent(t);
    if (eas.length === 0) return { status: 'missing', note: 'No matching event in this sports day' };
    const ea = eas[0];
    let rows = results.filter(r => r.event_activity_id === ea.id && parseFloat(r.result_value) > 0 && parseFloat(r.result_value) < 9000);
    if (t.only === 'U13') rows = rows.filter(r => agIs(stuOf(r).age_group, 'U13'));
    let note = eas.length > 1 ? `More than one matching event — using ${ea.name}` : '';
    if (t.kind === 'sprint') {
      const champ = rows.filter(r => !(r.heat > 1));
      if (champ.length) rows = champ;
      else if (rows.length) note = `No ${t.only || ''} runner in the championship heat — fastest from any heat`.replace('  ', ' ');
    }
    if (rows.length === 0) return { status: 'pending', ea, note: note || 'No results yet' };
    const ranked = scoreActivityResults(ea, rows.map(r => ({ ...r, heat: null })));
    let winners = ranked.filter(r => r.place === 1);
    if (t.only === 'U14') {
      const u14 = winners.filter(w => agIs(stuOf(w).age_group, 'U14'));
      if (u14.length === 0) {
        const w = winners[0] && stuOf(winners[0]);
        return { status: winners.some(x => x.needs_jumpoff) ? 'jumpoff' : 'na', ea, note: w ? `N/A — won outright by a U13 (${w.first_name} ${w.last_name})` : 'N/A' };
      }
      winners = u14;
    }
    return { status: winners.some(w => w.needs_jumpoff) ? 'jumpoff' : 'ok', ea, winners, note, tied: winners.length > 1 };
  };

  const ludorum = t => {
    const tally = {};
    scored.rows.forEach(r => {
      const ea = activities.find(a => a.id === r.event_activity_id);
      if (!ea || isRelayEaOf(ea)) return;
      const s = stuOf(r);
      if (!agIs(s.age_group, t.only) || genderKey(s.gender) !== t.g) return;
      tally[r.student_id] = tally[r.student_id] || { s, pts: 0, events: 0 };
      tally[r.student_id].pts += r.calculated_points || 0;
      tally[r.student_id].events += 1;
    });
    return Object.values(tally).sort((a, b) => b.pts - a.pts || byName(a.s, b.s)).slice(0, 3);
  };

  const fmtValue = (ea, r) => {
    if (!ea || !r) return '';
    const v = parseFloat(r.result_value);
    const unit = (ea.unit || '').toLowerCase();
    if (unit.startsWith('min')) return `${v.toFixed(2).replace('.', ':')} min`;
    if (unit.startsWith('s') || ea.activity_type === 'track') return `${v.toFixed(2)} s`;
    return `${v.toFixed(2)} m`;
  };
  const houseDot = h => <span className={`inline-block w-2.5 h-2.5 rounded-full ${getHouseColor(h, houseColors)}`}/>;
  const person = s => <span className="inline-flex items-center gap-1.5">{houseDot(s.house)}<span className="font-semibold text-slate-900 dark:text-white">{s.first_name} {s.last_name}</span><span className="text-slate-400 text-xs">({s.house}{s.class ? ` · ${s.class}` : ''})</span></span>;

  const rowsOut = list.map((t, i) => {
    if (t.kind === 'house') return { t, i, status: scored.standings.length ? 'ok' : 'pending', house: scored.standings };
    if (t.kind === 'spirit') return { t, i, status: spirit ? 'ok' : 'judged' };
    if (t.kind === 'ludorum') { const top = ludorum(t); return { t, i, status: top.length ? (top[1] && top[1].pts === top[0].pts ? 'tie' : 'ok') : 'pending', top }; }
    return { t, i, ...eventWinners(t) };
  });
  const issues = rowsOut.filter(r => ['jumpoff', 'missing', 'tie'].includes(r.status) || r.tied).length;
  const pending = rowsOut.filter(r => r.status === 'pending' || r.status === 'judged').length;

  const badge = r => {
    if (r.status === 'jumpoff') return <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">Jump-off needed</span>;
    if (r.status === 'missing') return <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300">Event not found</span>;
    if (r.status === 'na') return <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-slate-100 text-slate-500 dark:bg-slate-700 dark:text-slate-300">Not awarded</span>;
    if (r.status === 'pending') return <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-slate-100 text-slate-500 dark:bg-slate-700 dark:text-slate-300">Waiting for results</span>;
    if (r.status === 'tie' || r.tied) return <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">Tied</span>;
    return null;
  };

  return (
    <PageTransition keyProp="trophies">
      <div className="space-y-4">
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div>
            <h1 className="text-2xl font-bold text-slate-900 dark:text-white flex items-center gap-2"><Award size={24} className="text-amber-500"/> Trophies</h1>
            <p className="text-sm text-slate-500 dark:text-slate-400">Winners from the saved results, using the same scoring as Live Standings. Refresh before the prize-giving.</p>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            {events.length > 1 && (
              <select value={selectedEventId} onChange={e => setSelectedEventId(e.target.value)} className="px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-lg bg-white dark:bg-slate-700 dark:text-white text-sm">
                {events.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
              </select>
            )}
            <Button onClick={load} variant="secondary" disabled={isLoading}>{isLoading ? <Loader2 size={16} className="animate-spin"/> : <Radio size={16}/>} Refresh</Button>
            <Button onClick={() => window.print()} variant="secondary"><Printer size={16}/> Print</Button>
          </div>
        </div>

        {list.length === 0 ? (
          <Card><p className="text-sm text-slate-500">No trophy list has been set up for your school yet.</p></Card>
        ) : (
          <>
            <div className="flex flex-wrap gap-2 text-sm">
              {loadedAt && <span className="px-3 py-1 rounded-full bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300">Updated {loadedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>}
              {issues > 0 && <span className="px-3 py-1 rounded-full bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300 font-semibold">{issues} need attention</span>}
              {pending > 0 && <span className="px-3 py-1 rounded-full bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300">{pending} still to decide</span>}
            </div>
            <Card className="!p-0 overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-sm text-left">
                  <thead className="bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 border-b border-slate-200 dark:border-slate-600">
                    <tr>
                      <th className="px-3 py-2 font-semibold w-12">#</th>
                      <th className="px-3 py-2 font-semibold">Trophy</th>
                      <th className="px-3 py-2 font-semibold">Event</th>
                      <th className="px-3 py-2 font-semibold">Winner</th>
                      <th className="px-3 py-2 font-semibold">Result</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-700">
                    {rowsOut.map(r => {
                      const t = r.t;
                      const eventLabel = t.kind === 'house' || t.kind === 'spirit' || t.kind === 'ludorum'
                        ? t.label
                        : `${t.g === 'Girls' ? 'G' : 'B'} ${t.only || t.age} ${t.label || TROPHY_KIND_LABEL[t.kind]}`;
                      return (
                        <tr key={r.i} className={`align-top ${r.status === 'jumpoff' || r.status === 'missing' ? 'bg-amber-50/60 dark:bg-amber-900/10' : ''}`}>
                          <td className="px-3 py-2 text-slate-400 font-mono text-xs">{t.no}</td>
                          <td className="px-3 py-2 font-semibold text-slate-800 dark:text-slate-100">{t.name}</td>
                          <td className="px-3 py-2 text-slate-600 dark:text-slate-300 whitespace-nowrap">{eventLabel}</td>
                          <td className="px-3 py-2">
                            <div className="flex flex-col gap-1">
                              {t.kind === 'house' && r.house?.length > 0 && (
                                <span className="inline-flex items-center gap-1.5">{houseDot(r.house[0].name)}<span className="font-semibold text-slate-900 dark:text-white">{r.house[0].name}</span>
                                  <span className="text-slate-400 text-xs">{r.house.map(h => `${h.name} ${h.points}`).join(' · ')}</span></span>
                              )}
                              {t.kind === 'spirit' && (
                                <select value={spirit} onChange={e => { setSpirit(e.target.value); try { localStorage.setItem(spiritKey, e.target.value); } catch (err) {} }}
                                  className="w-48 px-2 py-1.5 border border-slate-300 dark:border-slate-600 rounded-lg bg-white dark:bg-slate-700 dark:text-white text-sm">
                                  <option value="">Judged — choose house</option>
                                  {Object.keys(houseColors).sort().map(h => <option key={h} value={h}>{h}</option>)}
                                </select>
                              )}
                              {t.kind === 'ludorum' && r.top?.map((x, k) => (
                                <span key={x.s.id || k} className={k === 0 ? '' : 'text-xs opacity-70'}>{person(x.s)} <span className="text-xs text-slate-500">{x.pts} pts · {x.events} event{x.events !== 1 ? 's' : ''}</span></span>
                              ))}
                              {r.winners?.map(w => <span key={w.student_id}>{person(stuOf(w))}</span>)}
                              <span className="flex flex-wrap gap-1.5">{badge(r)}</span>
                              {r.note && <span className="text-xs text-slate-400">{r.note}</span>}
                            </div>
                          </td>
                          <td className="px-3 py-2 whitespace-nowrap">
                            {r.winners?.length > 0 && <span className="font-mono text-slate-700 dark:text-slate-200">{fmtValue(r.ea, r.winners[0])}</span>}
                            {r.winners?.some(w => w.is_new_record) && <span className="ml-2 inline-flex items-center gap-1 text-xs font-bold text-amber-600 dark:text-amber-400"><Trophy size={12}/> Record</span>}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </Card>
            <p className="text-xs text-slate-400">U13 trophies always go to the best U13 in the combined U14 (Open) event. An SV Award is only given when a U14 wins the event outright. Victor/Victrix Ludorum adds each U13's individual-event points (relays not counted) and shows the top three. Team Spirit is judged, so pick the house here; the choice is kept on this computer only.</p>
          </>
        )}
      </div>
    </PageTransition>
  );
};

const LiveStandingsModule = ({ user, showToast }) => {
  const [events, setEvents]             = useState([]);
  const [houseColors, setHouseColors]   = useState({});
  const [selectedEventId, setSelectedEventId] = useState('');
  const [standings, setStandings]       = useState([]);
  const [recentResults, setRecentResults] = useState([]);
  const [isLoading, setIsLoading]       = useState(true);
  const [projector, setProjector]       = useState(false);
  const [schoolName, setSchoolName]     = useState('');
  const [lastRefreshed, setLastRefreshed] = useState(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [sortMode, setSortMode]         = useState('event'); // 'event' | 'latest' | 'name'
  const [search, setSearch]             = useState('');

  useEffect(() => {
    const fetchEventsAndColors = async () => {
      try {
        const { data: hcData } = await supabase.from('school_houses').select('*').eq('school_id', user.school_id);
        const map = {};
        (hcData || []).forEach(h => { map[h.house_name] = h.house_color; });
        setHouseColors(map);
        const { data } = await supabase.from('events').select('*').eq('school_id', user.school_id).order('created_at', { ascending: false });
        if (data && data.length > 0) { setEvents(data); setSelectedEventId(data[0].id); }
        const { data: school } = await supabase.from('schools').select('name').eq('id', user.school_id).maybeSingle();
        if (school) setSchoolName(school.name);
      } catch (e) { console.error(e); showToast('Failed to load events', 'error'); }
    };
    fetchEventsAndColors();
  }, [user]);

  useEffect(() => {
    if (!selectedEventId) { setIsLoading(false); return; }
    const fetchLiveData = async () => {
      setIsLoading(true);
      try {
        const { data: activities } = await supabase.from('event_activities').select('id, name, activity_type, age_group, gender, unit, higher_is_better').eq('event_id', selectedEventId);
        if (!activities || activities.length === 0) { setStandings([]); setRecentResults([]); return; }
        const { data: results } = await fetchAllRows('event_results', '*, students(*)', ['event_activity_id', 'student_id'], q => q.in('event_activity_id', activities.map(a => a.id)));
        results.sort((a, b) => (b.recorded_at || '').localeCompare(a.recorded_at || ''));

        // FIX: Use shared calculateStandings — also mutates results with calculated_points
        const newStandings = calculateStandings(results, activities, houseColors);
        setStandings(newStandings);

        // Relays: one row per house team (its runners listed underneath), not one per runner
        const rows = [];
        const relayTeams = new Map();
        results.forEach(r => {
          const act = activities.find(a => a.id === r.event_activity_id);
          const relay = isRelayAct(act);
          let timeStr = '';
          try { timeStr = new Date(r.recorded_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); } catch (e) { timeStr = 'Just now'; }
          const sd = (Array.isArray(r.students) ? r.students[0] : r.students) || {};
          const v = parseFloat(r.result_value);
          const isPositionOnly = (relay || act?.activity_type === 'track') && v >= 9000;
          const metricDisplay = isPositionOnly ? `Pos ${Math.round(v) - 9000}`
            : act?.activity_type === 'long_distance' ? (() => { const m = Math.floor(v); return `${m}:${((v - m) * 100).toFixed(2).padStart(5, '0')}`; })()
            : `${r.result_value}${relay || act?.activity_type === 'track' ? 's' : (act?.unit && act.unit !== 'minutes' ? act.unit : 'm')}`;
          const name = `${sd.first_name || 'Unknown'} ${sd.last_name || ''}`.trim();
          const house = sd.house || 'Unassigned';
          // Sort keys: event (age, girls first, name), place within the event, child's surname
          const sortKeys = { ageN: parseInt((act?.age_group || '').match(/\d+/)?.[0] || '99', 10), genderR: /^(girls?|female)$/i.test(act?.gender || '') ? 0 : 1, actName: act?.name || '', place: r.place ?? null, heat: r.heat ?? 0, perf: (relay || ['track', 'long_distance'].includes(act?.activity_type) || act?.higher_is_better === false) ? (v || 0) : -(v || 0), surname: `${sd.last_name || ''} ${sd.first_name || ''}`.trim(), order: rows.length };
          if (relay) {
            const key = `${r.event_activity_id}|${house}`;
            const team = relayTeams.get(key);
            if (team) {
              team.runners.push(name);
              team.points = Math.max(team.points, r.calculated_points || 0);
              team.isRecord = team.isRecord || r.is_new_record;
              if (r.place != null && (team.place == null || r.place < team.place)) team.place = r.place;
              return;
            }
            const row = { id: r.id, event: `${act?.age_group} ${act?.gender} ${act?.name}`, time: timeStr, winner: `${house} relay team`, runners: [name], house, houseColor: getHouseColor(sd.house, houseColors), metric: metricDisplay, isRecord: r.is_new_record, points: r.calculated_points || 0, ...sortKeys, surname: `${house} relay` };
            relayTeams.set(key, row);
            rows.push(row);
            return;
          }
          rows.push({ id: r.id, event: `${act?.age_group} ${act?.gender} ${act?.name}`, time: timeStr, winner: name, house, houseColor: getHouseColor(sd.house, houseColors), metric: metricDisplay, isRecord: r.is_new_record, points: r.calculated_points || 0, placing: r.placing, ...sortKeys });
        });
        setRecentResults(rows);
      } catch (e) { console.error(e); } finally { setIsLoading(false); setIsRefreshing(false); setLastRefreshed(new Date()); }
    };
    fetchLiveData();
    const interval = setInterval(fetchLiveData, 30000);
    return () => clearInterval(interval);
  }, [selectedEventId, houseColors]);

  const eventName = events.find(e => e.id === selectedEventId)?.name || 'Sports Day';

  if (projector) return (
    <div className="fixed inset-0 bg-slate-900 z-50 flex flex-col p-8 overflow-auto">
      <div className="flex items-center justify-between mb-8">
        <div>
          <p className="text-sky-400 text-sm font-semibold uppercase tracking-widest mb-1">Live Standings</p>
          <h1 className="text-4xl font-black text-white">{eventName}</h1>
        </div>
        <div className="flex items-center gap-4">
          <span className="flex items-center gap-2 text-emerald-400 text-sm font-semibold">
            <span className="relative flex h-2.5 w-2.5"><span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"/><span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-emerald-500"/></span>
            Live
          </span>
          <button onClick={() => setProjector(false)} className="px-4 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-white text-sm font-semibold transition-colors flex items-center gap-2">
            <X size={16}/> Exit
          </button>
        </div>
      </div>
      <div className="flex-1 flex flex-col justify-center gap-4 max-w-2xl mx-auto w-full">
        {standings.length === 0 ? (
          <p className="text-slate-500 text-center text-xl">No results yet — waiting for first scores…</p>
        ) : standings.map((house, i) => {
          const maxPts = standings[0]?.points || 1;
          const pct    = Math.round((house.points / maxPts) * 100);
          const medals = ['🥇','🥈','🥉'];
          return (
            <div key={house.name} className="bg-white/5 rounded-2xl p-5 border border-white/10">
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-4">
                  <span className="text-3xl">{medals[i] || `${i+1}`}</span>
                  <div className={`w-4 h-10 rounded-full ${house.color}`}/>
                  <span className="text-2xl font-black text-white">{house.name}</span>
                </div>
                <span className="text-4xl font-black text-white">{house.points}<span className="text-lg text-slate-400 ml-1">pts</span></span>
              </div>
              <div className="w-full bg-white/10 rounded-full h-2">
                <div className={`${house.color} h-2 rounded-full transition-all`} style={{ width: `${pct}%` }}/>
              </div>
            </div>
          );
        })}
      </div>
      <p className="text-center text-slate-600 text-xs mt-8">Auto-refreshes every 30 seconds</p>
    </div>
  );


  // Event order: age, girls before boys, event name; then place (later sprint heats after, by heat and time), name
  const byEventThenPlace = (a, b) => (a.ageN - b.ageN) || (a.genderR - b.genderR) || a.actName.localeCompare(b.actName)
    || ((a.place ?? 999) - (b.place ?? 999)) || (a.heat - b.heat) || (a.perf - b.perf) || (b.points - a.points) || a.winner.localeCompare(b.winner);
  const shownResults = (() => {
    const q = search.trim().toLowerCase();
    const list = q ? recentResults.filter(r => [r.winner, r.house, r.event, ...(r.runners || [])].some(x => (x || '').toLowerCase().includes(q))) : recentResults;
    if (sortMode === 'latest') return [...list].sort((a, b) => a.order - b.order);
    if (sortMode === 'name') return [...list].sort((a, b) => a.surname.localeCompare(b.surname) || byEventThenPlace(a, b));
    return [...list].sort(byEventThenPlace);
  })();
  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-700 pb-4 hide-on-print">
        <div><h2 className="text-xl font-bold text-slate-900 dark:text-white">Live Standings &amp; Reports</h2><p className="text-sm text-slate-500 dark:text-slate-400">Real-time event scores and printable report.</p></div>
        <div className="flex items-center gap-3 flex-wrap">
          <select value={selectedEventId} onChange={(e) => setSelectedEventId(e.target.value)} className="px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-lg outline-none bg-white dark:bg-slate-700 dark:text-white font-medium text-slate-700">
            {events.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
          </select>
          <div className="flex items-center gap-1.5">
            <button onClick={() => { setIsRefreshing(true); setSelectedEventId(id => id); }} disabled={isRefreshing}
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-600 text-sm font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors disabled:opacity-50">
              <Loader2 size={15} className={isRefreshing ? 'animate-spin' : ''}/> Refresh
            </button>
            {lastRefreshed && <span className="text-xs text-slate-400 whitespace-nowrap">Updated {lastRefreshed.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>}
          </div>
          <button onClick={() => setProjector(true)} className="flex items-center gap-2 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-600 text-sm font-semibold text-slate-600 dark:text-slate-300 hover:bg-sky-50 dark:hover:bg-sky-900/20 hover:text-sky-600 hover:border-sky-300 transition-colors">
            <Radio size={16}/> Projector
          </button>
          <button onClick={() => {
            if (recentResults.length === 0) return;
            const header = ['Activity','Age Group','Gender','First Name','Last Name','House','Result','Points','Record'];
            const rows = recentResults.map(r => {
              const parts = r.event.split(' ');
              const ageGroup = parts[0] || '';
              const gender   = parts[1] || '';
              const actName  = parts.slice(2).join(' ');
              const [first, ...rest] = r.winner.split(' ');
              return [actName, ageGroup, gender, first, rest.join(' '), r.house, r.metric, r.points, r.isRecord ? 'Yes' : ''];
            });
            const csv = [header, ...rows].map(row => row.map(v => `"${String(v ?? '').replace(/"/g,'""')}"`).join(',')).join('\n');
            const blob = new Blob([csv], { type: 'text/csv' });
            const url  = URL.createObjectURL(blob);
            const a    = document.createElement('a');
            a.href     = url;
            a.download = `${(eventName || 'results').replace(/[^a-z0-9]/gi,'_')}_results.csv`;
            a.click();
            URL.revokeObjectURL(url);
          }} className="flex items-center gap-2 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-600 text-sm font-semibold text-slate-600 dark:text-slate-300 hover:bg-emerald-50 dark:hover:bg-emerald-900/20 hover:text-emerald-600 hover:border-emerald-300 transition-colors">
            <Download size={16}/> Export CSV
          </button>
          <Button onClick={() => window.print()} variant="secondary"><Printer size={18}/> Print Report</Button>
        </div>
      </div>

      {/* ── PRINT-ONLY REPORT ── */}
      <div className="print-only" style={{ fontFamily: 'Georgia, "Times New Roman", serif', color: '#0f172a' }}>
        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', borderBottom: '2px solid #0f172a', paddingBottom: '12px', marginBottom: '20px' }}>
          <div>
            {schoolName && <p style={{ fontSize: '10px', fontWeight: 400, textTransform: 'uppercase', letterSpacing: '0.15em', color: '#475569', margin: '0 0 6px', fontFamily: 'Arial, sans-serif' }}>{schoolName}</p>}
            <h1 style={{ fontSize: '22px', fontWeight: 700, margin: 0, letterSpacing: '-0.01em' }}>{eventName}</h1>
            <p style={{ fontSize: '12px', color: '#475569', margin: '4px 0 0', fontStyle: 'italic' }}>Official Results &amp; Standings</p>
          </div>
          <div style={{ textAlign: 'right', fontFamily: 'Arial, sans-serif' }}>
            <p style={{ fontSize: '11px', color: '#0f172a', margin: 0, fontWeight: 600 }}>{new Date().toLocaleDateString('en-ZA', { day: 'numeric', month: 'long', year: 'numeric' })}</p>
            <p style={{ fontSize: '10px', color: '#64748b', margin: '3px 0 0' }}>SportsDay Pro</p>
          </div>
        </div>

        {/* House standings */}
        <div className="print-avoid-break" style={{ marginBottom: '24px' }}>
          <h2 style={{ fontSize: '10px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.12em', color: '#475569', margin: '0 0 8px', fontFamily: 'Arial, sans-serif' }}>Overall House Standings</h2>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
            <thead>
              <tr style={{ borderTop: '1px solid #cbd5e1', borderBottom: '1px solid #cbd5e1' }}>
                <th style={{ padding: '6px 10px', textAlign: 'left', fontWeight: 700, fontFamily: 'Arial, sans-serif', fontSize: '11px', color: '#334155', width: '40px' }}>Pos</th>
                <th style={{ padding: '6px 10px', textAlign: 'left', fontWeight: 700, fontFamily: 'Arial, sans-serif', fontSize: '11px', color: '#334155' }}>House</th>
                <th style={{ padding: '6px 10px', textAlign: 'right', fontWeight: 700, fontFamily: 'Arial, sans-serif', fontSize: '11px', color: '#334155' }}>Points</th>
              </tr>
            </thead>
            <tbody>
              {standings.map((house, i) => {
                const ordinal = ['1st', '2nd', '3rd'][i] ?? `${i + 1}th`;
                return (
                  <tr key={house.name} style={{ borderBottom: '1px solid #e2e8f0', background: i === 0 ? '#f8f8f8' : 'white' }}>
                    <td style={{ padding: '8px 10px', fontWeight: i === 0 ? 700 : 400, fontStyle: i === 0 ? 'normal' : 'italic', color: '#334155', fontFamily: 'Arial, sans-serif', fontSize: '12px' }}>{ordinal}</td>
                    <td style={{ padding: '8px 10px', fontWeight: i === 0 ? 700 : 400, fontSize: '14px' }}>{house.name}</td>
                    <td style={{ padding: '8px 10px', textAlign: 'right', fontWeight: 700, fontSize: '16px', fontFamily: 'Arial, sans-serif' }}>{house.points}<span style={{ fontSize: '10px', fontWeight: 400, color: '#64748b', marginLeft: '3px' }}>pts</span></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Records broken today */}
        {(() => {
          const records = recentResults.filter(r => r.isRecord);
          if (records.length === 0) return null;
          return (
            <div className="print-avoid-break" style={{ marginBottom: '24px', borderLeft: '3px solid #0f172a', paddingLeft: '12px' }}>
              <h2 style={{ fontSize: '10px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.12em', color: '#475569', margin: '0 0 8px', fontFamily: 'Arial, sans-serif' }}>Records Set Today</h2>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid #cbd5e1' }}>
                    <th style={{ padding: '4px 8px', textAlign: 'left', fontWeight: 700, fontFamily: 'Arial, sans-serif', fontSize: '10px', color: '#334155' }}>Event</th>
                    <th style={{ padding: '4px 8px', textAlign: 'left', fontWeight: 700, fontFamily: 'Arial, sans-serif', fontSize: '10px', color: '#334155' }}>Athlete</th>
                    <th style={{ padding: '4px 8px', textAlign: 'left', fontWeight: 700, fontFamily: 'Arial, sans-serif', fontSize: '10px', color: '#334155' }}>House</th>
                    <th style={{ padding: '4px 8px', textAlign: 'right', fontWeight: 700, fontFamily: 'Arial, sans-serif', fontSize: '10px', color: '#334155' }}>Result</th>
                  </tr>
                </thead>
                <tbody>
                  {records.map(r => (
                    <tr key={r.id} style={{ borderBottom: '1px solid #e2e8f0' }}>
                      <td style={{ padding: '5px 8px', fontStyle: 'italic' }}>{r.event}</td>
                      <td style={{ padding: '5px 8px', fontWeight: 600 }}>{r.winner}</td>
                      <td style={{ padding: '5px 8px', color: '#475569', fontFamily: 'Arial, sans-serif', fontSize: '11px' }}>{r.house}</td>
                      <td style={{ padding: '5px 8px', textAlign: 'right', fontWeight: 700, fontFamily: 'Arial, sans-serif' }}>{r.metric}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        })()}

        {/* Results by activity */}
        {(() => {
          const grouped = {};
          [...recentResults].sort(byEventThenPlace).forEach(r => {
            if (!grouped[r.event]) grouped[r.event] = [];
            grouped[r.event].push(r);
          });
          const ordinals = ['1st', '2nd', '3rd'];
          return Object.entries(grouped).map(([eventLabel, rows]) => {
            const sorted = rows;
            return (
              <div key={eventLabel} className="print-avoid-break" style={{ marginBottom: '18px' }}>
                <h3 style={{ fontSize: '12px', fontWeight: 700, margin: '0 0 0', borderBottom: '1px solid #0f172a', paddingBottom: '3px', fontFamily: 'Arial, sans-serif' }}>{eventLabel}</h3>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                  <tbody>
                    {sorted.map((r, ri) => (
                      <tr key={r.id} style={{ borderBottom: '1px solid #e2e8f0' }}>
                        <td style={{ padding: '4px 8px', width: '36px', fontFamily: 'Arial, sans-serif', fontSize: '11px', color: '#475569', fontStyle: ri >= 3 ? 'italic' : 'normal' }}>{ordinals[ri] ?? `${ri + 1}th`}</td>
                        <td style={{ padding: '4px 8px', fontWeight: ri < 3 ? 600 : 400 }}>{r.winner}{r.runners && <div style={{ fontSize: '10px', fontWeight: 400, color: '#64748b' }}>{r.runners.join(', ')}</div>}</td>
                        <td style={{ padding: '4px 8px', color: '#475569', fontFamily: 'Arial, sans-serif', fontSize: '11px' }}>{r.house}</td>
                        <td style={{ padding: '4px 8px', textAlign: 'center', fontFamily: 'Arial, sans-serif', fontSize: '11px', color: '#475569' }}>+{r.points} pts</td>
                        <td style={{ padding: '4px 8px', textAlign: 'right', fontFamily: 'monospace', fontWeight: 600 }}>
                          {r.isRecord ? '* ' : ''}{r.metric}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          });
        })()}

        <div style={{ marginTop: '24px', borderTop: '1px solid #cbd5e1', paddingTop: '6px', display: 'flex', justifyContent: 'space-between', fontFamily: 'Arial, sans-serif', fontSize: '9px', color: '#94a3b8' }}>
          <span>* denotes new school record</span>
          <span>Generated by SportsDay Pro · {new Date().toLocaleString()}</span>
        </div>
      </div>

      {isLoading ? (
        <div className="text-center py-12 screen-only"><Loader2 className="animate-spin mx-auto text-slate-400" size={32}/></div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start screen-only">
          <div className="lg:col-span-4 space-y-4 print-full-width">
            <h3 className="font-bold text-slate-900 dark:text-slate-200 uppercase tracking-widest text-sm flex items-center gap-2 mb-4"><Trophy size={16} className="text-amber-500"/> Overall Points</h3>
            {standings.length === 0 ? (
              <div className="text-center py-8 text-slate-500 dark:text-slate-400 border-2 border-dashed border-slate-300 dark:border-slate-600 rounded-lg bg-slate-50 dark:bg-slate-800/50">No points calculated yet.</div>
            ) : standings.map((house, i) => (
              <div key={house.name} className="bg-white dark:bg-slate-800 p-4 rounded-xl shadow-sm border border-slate-200 dark:border-slate-700 flex items-center justify-between">
                <div className="flex items-center gap-4"><span className="text-2xl font-bold text-slate-300 dark:text-slate-600 w-4">{i + 1}</span><div className={`w-3 h-10 rounded-full ${house.color}`}></div><span className="font-bold text-slate-900 dark:text-white">{house.name}</span></div>
                <span className="text-2xl font-black text-slate-800 dark:text-white">{house.points} <span className="text-xs text-slate-500 dark:text-slate-400 font-bold uppercase">pts</span></span>
              </div>
            ))}
          </div>
          <div className="lg:col-span-8 space-y-4 print-full-width mt-8 lg:mt-0">
            <h3 className="font-bold text-slate-900 dark:text-slate-200 uppercase tracking-widest text-sm flex items-center gap-2 mb-4"><ClipboardList size={16} className="text-blue-500"/> Complete Results</h3>
            {recentResults.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Find a child, house or event…"
                  className="flex-1 min-w-[180px] px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-xl text-sm bg-white dark:bg-slate-700 dark:text-white outline-none focus:ring-2 focus:ring-sky-500"/>
                <div className="flex rounded-xl border border-slate-200 dark:border-slate-600 overflow-hidden text-sm font-semibold">
                  {[['event', 'By event'], ['name', 'By name'], ['latest', 'Latest']].map(([k, label]) => (
                    <button key={k} onClick={() => setSortMode(k)}
                      className={`px-3 py-2 transition-colors ${sortMode === k ? 'bg-sky-500 text-white' : 'bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700'}`}>{label}</button>
                  ))}
                </div>
              </div>
            )}
            {recentResults.length > 0 && shownResults.length === 0 ? (
              <div className="text-center py-8 text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-700 rounded-lg bg-slate-50 dark:bg-slate-800/50">No results match “{search}”.</div>
            ) : recentResults.length === 0 ? (
              <div className="text-center py-12 text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-700 rounded-lg bg-slate-50 dark:bg-slate-800/50">No results recorded for this event.</div>
            ) : (
              <div className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl overflow-hidden shadow-sm">
                <table className="w-full text-sm text-left">
                  <thead className="bg-slate-50 dark:bg-slate-700/60 text-slate-600 dark:text-slate-300 border-b border-slate-200 dark:border-slate-600"><tr><th className="px-4 py-3 font-semibold">Event</th><th className="px-4 py-3 font-semibold">Student</th><th className="px-4 py-3 font-semibold">House</th><th className="px-4 py-3 font-semibold text-center">Pts</th><th className="px-4 py-3 font-semibold text-right">Result</th></tr></thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-700">
                    {shownResults.map(r => (
                      <tr key={r.id} className="hover:bg-slate-50 dark:hover:bg-slate-700/30">
                        <td className="px-4 py-3 font-medium text-slate-900 dark:text-white">{r.event}</td>
                        <td className="px-4 py-3 text-slate-700 dark:text-slate-300">{r.winner}{r.runners && <div className="text-xs text-slate-400 dark:text-slate-500 mt-0.5">{r.runners.join(', ')}</div>}</td>
                        <td className="px-4 py-3"><span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-xs font-semibold bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-300"><div className={`w-2 h-2 rounded-full ${r.houseColor}`}></div> {r.house}</span></td>
                        <td className="px-4 py-3 text-center font-bold text-blue-600 dark:text-blue-400">+{r.points}</td>
                        <td className="px-4 py-3 text-right"><span className={`font-mono font-bold px-2 py-1 rounded ${r.isRecord ? 'bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-700' : 'bg-slate-100 dark:bg-slate-700 text-slate-900 dark:text-white'}`}>{r.isRecord && <Medal size={12} className="inline mr-1 -mt-0.5 text-amber-500"/>}{r.metric}</span></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

// ==========================================
// 10. ORGANISER PORTAL DASHBOARD
// Organiser trial data-entry view — same scoring UI as staff, locked to trials mode
const OrganiserTrialsModule = ({ user, showToast }) => (
  <div className="space-y-6">
    <div className="border-b border-slate-200 dark:border-slate-700 pb-4">
      <h1 className="text-2xl font-bold text-slate-900 dark:text-white">Trials</h1>
      <p className="text-slate-500 dark:text-slate-400 text-sm">Enter and review trial data for your students. To create or manage trial sessions, go to Planning.</p>
    </div>
    <StaffDashboard user={user} showToast={showToast} defaultMode="trials"/>
  </div>
);

// ==========================================
// CHECKLIST MODULE — student completion per event activity
// ==========================================
const ChecklistModule = ({ user, showToast, onBack }) => {
  const [eventActivities, setEventActivities] = useState([]);
  const [students, setStudents]               = useState([]);
  const [results, setResults]                 = useState(new Set());
  const [eaSessionCoverage, setEaSessionCoverage] = useState({});
  const [filterAgeGroup, setFilterAgeGroup]   = useState('All');
  const [filterGender, setFilterGender]       = useState('All');
  const [isLoading, setIsLoading]             = useState(false);

  useEffect(() => {
    const load = async () => {
      setIsLoading(true);
      try {
        const { data: evData } = await supabase.from('events').select('id').eq('school_id', user.school_id);
        const eventIds = (evData || []).map(e => e.id);
        const { data: trialData } = await supabase.from('trials').select('id').eq('school_id', user.school_id);
        const trialIds = (trialData || []).map(t => t.id);
        const [{ data: eaData }, { data: stuData }, { data: resData }, { data: sesData }] = await Promise.all([
          eventIds.length
            ? supabase.from('event_activities').select('id, name, age_group, gender').in('event_id', eventIds)
            : Promise.resolve({ data: [] }),
          fetchAllRows('students', 'id, first_name, last_name, class, age_group, gender', ['id'], q => q.eq('school_id', user.school_id)),
          trialIds.length
            ? fetchAllTrialResults(trialIds, 'student_id, activity_name, trial_id')
            : Promise.resolve({ data: [] }),
          trialIds.length
            ? supabase.from('trial_activity_sessions').select('trial_id, activity_name, event_activity_id, filters_json').in('trial_id', trialIds).not('event_activity_id', 'is', null)
            : Promise.resolve({ data: [] }),
        ]);
        setEventActivities(eaData || []);
        setStudents(stuData || []);
        // sesMap: "trialId|activityName" -> { event_activity_id, ageGroup, gender }
        const sesMap = {};
        (sesData || []).forEach(s => {
          sesMap[`${s.trial_id}|${s.activity_name}`] = {
            eaId: s.event_activity_id,
            ageGroup: s.filters_json?.ageGroup || 'All',
            gender: s.filters_json?.gender || 'All',
          };
        });
        // resultSet: "studentId|ea:eaId" (FK) OR "studentId|name:actName" (fallback)
        const rSet = new Set();
        (resData || []).forEach(r => {
          const ses = sesMap[`${r.trial_id}|${r.activity_name}`];
          if (ses?.eaId) rSet.add(`${r.student_id}|ea:${ses.eaId}`);
          else rSet.add(`${r.student_id}|name:${r.activity_name}`);
        });
        setResults(rSet);
        // eaSessionCoverage: eaId -> Set of "ageGroup|gender" covered by linked trial sessions
        // Used to mark students as relevant (×) even if they have no result yet
        const coverage = {};
        (sesData || []).forEach(s => {
          if (!coverage[s.event_activity_id]) coverage[s.event_activity_id] = new Set();
          const ag = s.filters_json?.ageGroup || 'All';
          const g  = s.filters_json?.gender  || 'All';
          coverage[s.event_activity_id].add(`${ag}|${g}`);
        });
        setEaSessionCoverage(coverage);
      } catch (e) { if (showToast) showToast('Failed to load checklist data', 'error'); }
      finally { setIsLoading(false); }
    };
    load();
  }, [user]);

  // unique activity names (columns) — ordered by name
  const activityNames = React.useMemo(() => {
    const seen = new Set();
    const names = [];
    (eventActivities || []).forEach(ea => { if (!seen.has(ea.name)) { seen.add(ea.name); names.push(ea.name); } });
    return names.sort();
  }, [eventActivities]);

  // for each activity name, which age_group+gender combos + ea ids exist
  const activityCombos = React.useMemo(() => {
    const map = {};
    (eventActivities || []).forEach(ea => {
      if (!map[ea.name]) map[ea.name] = { combos: new Set(), ids: [] };
      map[ea.name].combos.add(`${ea.age_group}|${ea.gender}`);
      map[ea.name].ids.push(ea.id);
    });
    return map;
  }, [eventActivities]);

  const isRelevant = (student, actName) => {
    const entry = activityCombos[actName];
    if (!entry) return false;
    // Standard demographic match against event activity's own age_group/gender
    if (entry.combos.has(`${student.age_group}|${student.gender}`)) return true;
    // Check trial session coverage: a linked session may cover a different age group
    // (e.g. U13 session linked to a U14 Open activity) — student gets × not —
    for (const eaId of entry.ids) {
      const covered = eaSessionCoverage[eaId];
      if (covered) {
        for (const combo of covered) {
          const [ag, g] = combo.split('|');
          const ageMatch = ag === 'All' || ag === student.age_group;
          const genMatch = g  === 'All' || g  === student.gender;
          if (ageMatch && genMatch) return true;
        }
      }
      // Also relevant if they already have a FK-linked result
      if (results.has(`${student.id}|ea:${eaId}`)) return true;
    }
    return false;
  };

  // Check if a student has trial data for an activity — prefer FK match, fall back to name match
  const hasResult = (student, actName) => {
    const entry = activityCombos[actName];
    if (!entry) return false;
    // FK match: check if student has result linked to any of this activity's event_activity ids
    for (const eaId of entry.ids) {
      if ((results).has(`${student.id}|ea:${eaId}`)) return true;
    }
    // Name fallback for sessions not yet linked
    return (results).has(`${student.id}|name:${actName}`);
  };

  const filteredStudents = React.useMemo(() => {
    return (students || []).filter(s => {
      if (filterAgeGroup !== 'All' && s.age_group !== filterAgeGroup) return false;
      if (filterGender !== 'All' && s.gender !== filterGender) return false;
      return true;
    }).sort((a, b) => {
      const ag = (a.age_group || '').localeCompare(b.age_group || '', undefined, { numeric: true });
      if (ag !== 0) return ag;
      const gc = (a.gender || '').localeCompare(b.gender || '');
      if (gc !== 0) return gc;
      return (a.last_name || '').localeCompare(b.last_name || '');
    });
  }, [students, filterAgeGroup, filterGender]);

  const ageGroups = React.useMemo(() =>
    ['All', ...[...new Set((students || []).map(s => s.age_group).filter(Boolean))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))],
    [students]
  );

  const selectClass = "px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-xl text-sm bg-white dark:bg-slate-700 dark:text-white outline-none focus:ring-2 focus:ring-sky-500";

  return (
    <div className="space-y-4">
      <style>{`@media print { .hide-on-print { display: none !important; } body { font-size: 11px; } }`}</style>
      <div className="flex items-center gap-3 hide-on-print">
        <button onClick={onBack} className="p-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300">
          <ChevronLeft size={18}/>
        </button>
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white">Student Completion Checklist</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">Who has trial data for each event activity</p>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <button onClick={() => {
            // Use all students when no filter applied; filtered set when a filter is active
            const filterActive = filterAgeGroup !== 'All' || filterGender !== 'All';
            const printStudents = filterActive ? filteredStudents : [...(students || [])].sort((a,b) => {
              const ag = (a.age_group||'').localeCompare(b.age_group||'',undefined,{numeric:true});
              if (ag !== 0) return ag;
              return (a.last_name||'').localeCompare(b.last_name||'');
            });
            // Build class-grouped print view
            const classes = [...new Set(printStudents.map(s => s.class || 'No Class').filter(Boolean))].sort();
            const escHtml = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
            const sections = classes.map((cls, ci) => {
              const classStudents = printStudents.filter(s => (s.class || 'No Class') === cls);
              const relevantActs = activityNames.filter(a => classStudents.some(s => isRelevant(s, a)));
              if (classStudents.length === 0) return '';
              const headerRow = relevantActs.map(a => `<th class="grp-col" style="max-width:80px;word-break:break-word">${escHtml(a)}</th>`).join('');
              const bodyRows = classStudents.map(student => {
                const cells = relevantActs.map(a => {
                  if (!isRelevant(student, a)) return `<td class="tick na">—</td>`;
                  const has = hasResult(student, a);
                  return has ? `<td class="tick done">✓</td>` : `<td class="tick miss">✗</td>`;
                }).join('');
                return `<tr><td class="name-col">${escHtml(student.last_name)}, ${escHtml(student.first_name)}</td><td class="grp-col" style="text-align:center;color:#64748b;font-size:10px">${escHtml(student.age_group||'')}</td>${cells}</tr>`;
              }).join('');
              const pb = ci < classes.length - 1 ? ' page-break' : '';
              const done = classStudents.filter(s => relevantActs.some(a => isRelevant(s,a) && hasResult(s,a))).length;
              return `<div class="class-block${pb}"><div class="class-header"><span class="class-name">${escHtml(cls)}</span><span class="class-count">${classStudents.length} students · ${done} with results</span></div><table><thead><tr><th class="name-col">Student</th><th class="grp-col">Group</th>${headerRow}</tr></thead><tbody>${bodyRows}</tbody></table><p class="legend">✓ trial recorded &nbsp;·&nbsp; ✗ not yet recorded &nbsp;·&nbsp; — not in this event</p></div>`;
            }).join('');
            const win = window.open('', '_blank', 'width=900,height=700');
            if (!win) return;
            const printDate = new Date().toLocaleDateString('en-GB',{day:'numeric',month:'long',year:'numeric'});
            const css = `
              *{box-sizing:border-box;margin:0;padding:0}
              body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;background:#fff;color:#1e293b;padding:24px;font-size:11px}
              .doc-header{display:flex;align-items:flex-end;justify-content:space-between;border-bottom:3px solid #0ea5e9;padding-bottom:10px;margin-bottom:20px}
              .doc-title{font-size:20px;font-weight:700;color:#0f172a;letter-spacing:-0.3px}
              .doc-sub{font-size:11px;color:#64748b;margin-top:2px}
              .doc-meta{text-align:right;font-size:10px;color:#94a3b8}
              .class-block{margin-bottom:16px}
              .class-header{display:flex;align-items:center;gap:10px;background:linear-gradient(90deg,#0ea5e9 0%,#38bdf8 100%);color:#fff;padding:7px 12px;border-radius:6px 6px 0 0}
              .class-name{font-size:13px;font-weight:700;letter-spacing:0.2px}
              .class-count{font-size:10px;opacity:0.85;margin-left:auto}
              table{width:100%;border-collapse:collapse;border:1px solid #e2e8f0;border-top:none}
              thead tr{background:#f8fafc}
              th{padding:5px 7px;border:1px solid #e2e8f0;font-size:9.5px;font-weight:600;color:#475569;text-align:center;vertical-align:bottom;line-height:1.3}
              th.name-col{text-align:left;min-width:110px}
              th.grp-col{min-width:46px}
              td{padding:4px 7px;border:1px solid #e8edf2;vertical-align:middle}
              tr:nth-child(even) td{background:#f8fafc}
              td.name-col{font-weight:600;white-space:nowrap;color:#0f172a}
              td.grp-col{text-align:center;color:#64748b;font-size:10px}
              td.tick{text-align:center}
              td.tick.done{background:#dcfce7;color:#15803d;font-weight:700;font-size:13px}
              td.tick.miss{background:#fff;color:#cbd5e1;font-size:12px}
              td.tick.na{background:#f8fafc;color:#cbd5e1;font-size:11px}
              .legend{font-size:9px;color:#94a3b8;margin-top:5px;padding:0 2px}
              @media print{
                body{padding:10px}
                .page-break{page-break-after:always}
                @page{margin:12mm 10mm}
              }
            `;
            win.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Checklist by Class</title><style>${css}</style></head><body><div class="doc-header"><div><div class="doc-title">Student Completion Checklist</div><div class="doc-sub">Sports Day — by Class${filterActive?' · Filtered view':''}</div></div><div class="doc-meta">Printed ${printDate}</div></div>${sections || '<p style="color:#94a3b8;padding:20px">No student data found.</p>'}</body></html>`);
            win.document.close();
            win.focus();
            win.onload = () => win.print();
          }} className="flex items-center gap-2 px-4 py-2 bg-emerald-500 hover:bg-emerald-600 text-white rounded-xl text-sm font-semibold transition-colors">
            <Printer size={15}/> Print by Class
          </button>
          <button onClick={() => window.print()} className="flex items-center gap-2 px-4 py-2 bg-sky-500 hover:bg-sky-600 text-white rounded-xl text-sm font-semibold transition-colors">
            <Printer size={15}/> Print
          </button>
        </div>
      </div>

      <div className="flex gap-2 flex-wrap hide-on-print">
        <select value={filterAgeGroup} onChange={e => setFilterAgeGroup(e.target.value)} className={selectClass}>
          {ageGroups.map(ag => <option key={ag} value={ag}>{ag === 'All' ? 'All age groups' : ag}</option>)}
        </select>
        <select value={filterGender} onChange={e => setFilterGender(e.target.value)} className={selectClass}>
          {['All', 'Boys', 'Girls'].map(g => <option key={g} value={g}>{g === 'All' ? 'All genders' : g}</option>)}
        </select>
      </div>

      {isLoading ? (
        <div className="flex justify-center py-16"><Loader2 className="animate-spin text-slate-300" size={28}/></div>
      ) : activityNames.length === 0 ? (
        <div className="text-center py-16 text-slate-400">
          <ClipboardList size={40} className="mx-auto mb-3 opacity-30"/>
          <p className="font-semibold">No event activities found</p>
          <p className="text-sm mt-1">Add event activities in the Planning section first</p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 dark:bg-slate-700/60 border-b border-slate-200 dark:border-slate-600 sticky top-0">
              <tr>
                <th className="px-4 py-3 text-left font-semibold text-slate-700 dark:text-slate-200 whitespace-nowrap">Student</th>
                <th className="px-3 py-3 text-left font-semibold text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">Class</th>
                <th className="px-3 py-3 text-left font-semibold text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">Age Group</th>
                {activityNames.map(a => {
                  const eligible = filteredStudents.filter(s => isRelevant(s, a));
                  const done = eligible.filter(s => hasResult(s, a)).length;
                  const allDone = eligible.length > 0 && done === eligible.length;
                  return (
                    <th key={a} className="px-3 py-3 text-center font-semibold text-xs text-slate-600 dark:text-slate-300">
                      <div className="whitespace-nowrap">{a}</div>
                      <div className={`font-normal font-mono mt-0.5 ${allDone ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-500 dark:text-amber-400'}`}>
                        {done}<span className="text-slate-400">/{eligible.length}</span>
                      </div>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-700/50">
              {filteredStudents.length === 0 ? (
                <tr><td colSpan={3 + activityNames.length} className="text-center py-10 text-slate-400">No students match the current filter.</td></tr>
              ) : filteredStudents.map(student => (
                <tr key={student.id} className="hover:bg-slate-50 dark:hover:bg-slate-700/20 transition-colors">
                  <td className="px-4 py-2.5 font-medium text-slate-900 dark:text-white whitespace-nowrap">{student.last_name}, {student.first_name}</td>
                  <td className="px-3 py-2.5 text-slate-500 dark:text-slate-400">{student.class}</td>
                  <td className="px-3 py-2.5 text-slate-500 dark:text-slate-400">{student.age_group}</td>
                  {activityNames.map(a => {
                    if (!isRelevant(student, a)) {
                      return <td key={a} className="px-3 py-2.5 text-center bg-slate-50 dark:bg-slate-700/30 text-slate-300 dark:text-slate-600 text-xs">—</td>;
                    }
                    const has = hasResult(student, a);
                    return (
                      <td key={a} className={`px-3 py-2.5 text-center ${has ? 'bg-emerald-50 dark:bg-emerald-900/10' : ''}`}>
                        {has
                          ? <CheckCircle2 size={16} className="text-emerald-500 mx-auto"/>
                          : <X size={14} className="text-slate-300 dark:text-slate-600 mx-auto"/>}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-xs text-slate-400 hide-on-print">
        {filteredStudents.length} students · {activityNames.length} event activities · {results.size} total trial records
      </p>
    </div>
  );
};

// ==========================================
// RACE SHEETS — printable lane lists for race checkers (one page per age+gender) and house captains
// Sprint lanes: houses in blocks of SPRINT_HEAT_GROUP (Disa 1–3, Protea 4–6, Erica 7–9), the house's
// fastest in its lowest lane. Relays: one lane per house in the same order (Disa 1, Protea 2, Erica 3).
// Middle distance: no lanes.
// ==========================================
const LANE_HOUSE_ORDER = ['disa', 'protea', 'erica'];
// Relay lanes from the race organiser (inside = lane 1, middle = 2, outside = 3), per gender and age group.
// U13 and older run the Open relay. Groups not listed fall back to LANE_HOUSE_ORDER.
const RELAY_LANE_ORDER = {
  'boys|10':  ['erica', 'protea', 'disa'],   'girls|10':  ['disa', 'erica', 'protea'],
  'boys|11':  ['protea', 'disa', 'erica'],   'girls|11':  ['erica', 'protea', 'disa'],
  'boys|12':  ['disa', 'erica', 'protea'],   'girls|12':  ['protea', 'disa', 'erica'],
  'boys|open': ['erica', 'protea', 'disa'],  'girls|open': ['disa', 'erica', 'protea'],
};
const printRaceSheets = (kind, { eventActivities, students, selections, houseColors }) => {
  const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const houses = [...new Set((students || []).map(s => s.house).filter(Boolean))].sort((a, b) => {
    const ia = LANE_HOUSE_ORDER.indexOf(a.toLowerCase()), ib = LANE_HOUSE_ORDER.indexOf(b.toLowerCase());
    return ((ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)) || a.localeCompare(b);
  });
  const hIdx = h => houses.indexOf(h);
  const sprintLane = r => hIdx(r.student.house) * SPRINT_HEAT_GROUP + ((r.houseRank - 1) % SPRINT_HEAT_GROUP) + 1;
  const relayOrder = ea => {
    const n = parseInt((ea?.age_group || '').match(/\d+/)?.[0] || '0', 10);
    const age = n >= 13 || /open/i.test(ea?.age_group || '') ? 'open' : String(n);
    const g = /^(girls?|female)$/i.test((ea?.gender || '').trim()) ? 'girls' : 'boys';
    const order = RELAY_LANE_ORDER[`${g}|${age}`];
    return order && houses.every(h => order.includes(h.toLowerCase())) ? houses.slice().sort((a, b) => order.indexOf(a.toLowerCase()) - order.indexOf(b.toLowerCase())) : houses;
  };
  const relayLane = (h, ea) => relayOrder(ea).indexOf(h) + 1;
  const LANE_POS = ['Inside', 'Middle', 'Outside'];
  const laneKey = houses.map((h, i) => `${esc(h)} ${i * SPRINT_HEAT_GROUP + 1}–${(i + 1) * SPRINT_HEAT_GROUP}`).join(' · ');
  const relayKey = ea => relayOrder(ea).map((h, i) => `${esc(h)} lane ${i + 1}${relayOrder(ea).length === 3 ? ` (${LANE_POS[i].toLowerCase()})` : ''}`).join(' · ');
  const dot = h => `<span class="dot" style="background:${esc(houseColors?.[h] || '#94a3b8')}"></span>`;
  const nm = s => `${esc(s.first_name)} ${esc(s.last_name)}`;
  const ageNum = ag => parseInt((ag || '').match(/\d+/)?.[0] || '99', 10);
  const genderRank = g => (/^(girls?|female)$/i.test(g || '') ? 0 : 1);
  const groupLabel = ea => `${(ea.age_group || '').trim()} ${(ea.gender || '').trim()}`.trim();
  const typeOf = ea => isRelayEaOf(ea) ? 'relay' : isTrackEaOf(ea) ? 'sprint' : ea.activity_type === 'long_distance' ? 'md' : null;

  // One event activity per name/age/gender (a school can have several events), in age then girls-first order
  const seen = new Set();
  const eas = (eventActivities || []).filter(ea => {
    if (!typeOf(ea)) return false;
    const k = `${ea.name}|${normAg(ea.age_group)}|${(ea.gender || '').toLowerCase()}`;
    if (seen.has(k)) return false;
    seen.add(k); return true;
  }).sort((a, b) => (ageNum(a.age_group) - ageNum(b.age_group)) || (genderRank(a.gender) - genderRank(b.gender)) || a.name.localeCompare(b.name));
  const entriesOf = ea => (selections[ea.id] || []).filter(r => r.student);
  const limitOf = ea => isRelayEaOf(ea) ? (ea.participants_per_house || 4) : (ea.participants_per_house || null);
  const roleOf = (ea, r) => {
    const t = typeOf(ea);
    if (t === 'sprint') return r.heat != null ? 'in' : null;
    if (r.selected) return 'in';
    const lim = limitOf(ea);
    return lim && r.houseRank === lim + 1 ? 'reserve' : null;
  };

  const page = (title, sub, key, body) => `<section class="page"><div class="doc-header"><div><div class="doc-title">${title}</div><div class="doc-sub">${sub}</div></div><div class="doc-meta">${key}</div></div>${body}</section>`;
  let pages = [];
  let docTitle = '';

  if (kind === 'sprint') {
    docTitle = 'Sprint race sheets';
    pages = eas.filter(ea => typeOf(ea) === 'sprint').map(ea => {
      const entries = entriesOf(ea).filter(r => r.heat != null);
      if (!entries.length) return '';
      const heats = [...new Set(entries.map(r => r.heat))].sort((a, b) => a - b);
      const lanes = houses.length * SPRINT_HEAT_GROUP;
      const blocks = heats.map(h => {
        const byLane = {};
        entries.filter(r => r.heat === h).forEach(r => { byLane[sprintLane(r)] = r; });
        const rows = Array.from({ length: lanes }, (_, i) => {
          const r = byLane[i + 1];
          return r
            ? `<tr><td class="lane">${i + 1}</td><td class="name">${nm(r.student)}</td><td class="house">${dot(r.student.house)}${esc(r.student.house)}</td><td class="cls">${esc(r.student.class)}</td><td class="box"></td></tr>`
            : `<tr class="empty"><td class="lane">${i + 1}</td><td class="name">—</td><td></td><td></td><td class="box"></td></tr>`;
        }).join('');
        return `<div class="block"><div class="block-title">Heat ${h}${h === 1 ? ' <span class="tag">Championship</span>' : ''}</div><table><thead><tr><th class="lane">Lane</th><th>Name</th><th>House</th><th>Class</th><th class="box">Place</th></tr></thead><tbody>${rows}</tbody></table></div>`;
      }).join('');
      return page(`${esc(groupLabel(ea))} — ${esc(ea.name)}`, `Race checker sheet · ${heats.length} heat${heats.length !== 1 ? 's' : ''}`, `Lanes: ${laneKey}`, `<div class="grid">${blocks}</div>`);
    });
  } else if (kind === 'relay') {
    docTitle = 'Relay race sheets';
    pages = eas.filter(ea => typeOf(ea) === 'relay').map(ea => {
      const entries = entriesOf(ea);
      if (!entries.length) return '';
      const rows = relayOrder(ea).map(h => {
        const team = entries.filter(r => r.student.house === h);
        const runners = team.filter(r => roleOf(ea, r) === 'in').map(r => `<div>${nm(r.student)} <span class="muted">${esc(r.student.class)}</span></div>`).join('') || '<span class="muted">No team</span>';
        const res = team.filter(r => roleOf(ea, r) === 'reserve').map(r => `${nm(r.student)} <span class="muted">${esc(r.student.class)}</span>`).join(', ');
        return `<tr><td class="lane big">${relayLane(h, ea)}</td><td class="house">${dot(h)}<b>${esc(h)}</b>${relayOrder(ea).length === 3 ? `<div class="muted small">${LANE_POS[relayLane(h, ea) - 1]}</div>` : ''}</td><td class="name">${runners}${res ? `<div class="muted small">Reserve: ${res}</div>` : ''}</td><td class="box"></td><td class="box"></td></tr>`;
      }).join('');
      return page(`${esc(groupLabel(ea))} — ${esc(ea.name)}`, 'Race checker sheet', `Lanes: ${relayKey(ea)}`, `<table class="relay"><thead><tr><th class="lane">Lane</th><th>House</th><th>Runners</th><th class="box">Time</th><th class="box">Place</th></tr></thead><tbody>${rows}</tbody></table>`);
    });
  } else if (kind === 'md') {
    docTitle = 'Middle distance race sheets';
    pages = eas.filter(ea => typeOf(ea) === 'md').map(ea => {
      const entries = entriesOf(ea);
      const runners = entries.filter(r => roleOf(ea, r) === 'in').sort((a, b) => (hIdx(a.student.house) - hIdx(b.student.house)) || (a.houseRank - b.houseRank));
      if (!runners.length) return '';
      const rows = runners.map((r, i) => `<tr><td class="lane">${i + 1}</td><td class="name">${nm(r.student)}</td><td class="house">${dot(r.student.house)}${esc(r.student.house)}</td><td class="cls">${esc(r.student.class)}</td><td class="box"></td><td class="box"></td></tr>`).join('');
      const reserves = entries.filter(r => roleOf(ea, r) === 'reserve').sort((a, b) => hIdx(a.student.house) - hIdx(b.student.house));
      const resHtml = reserves.length ? `<p class="reserves"><b>Reserves:</b> ${reserves.map(r => `${nm(r.student)} (${esc(r.student.house)})`).join(' · ')}</p>` : '';
      return page(`${esc(groupLabel(ea))} — ${esc(ea.name)}`, `Race checker sheet · ${runners.length} runners`, 'No lanes', `<table><thead><tr><th class="lane">#</th><th>Name</th><th>House</th><th>Class</th><th class="box">Time</th><th class="box">Place</th></tr></thead><tbody>${rows}</tbody></table>${resHtml}`);
    });
  } else if (kind === 'captains') {
    docTitle = 'House captain lists';
    // Per house: one row per child per age+gender group, with their sprint heat/lane, relay and middle distance
    const groups = new Map(); // groupKey -> { label, order, rows: Map(student_id -> row) }
    eas.forEach(ea => {
      const t = typeOf(ea);
      const gk = `${ageNum(ea.age_group)}|${genderRank(ea.gender)}|${groupLabel(ea)}`;
      if (!groups.has(gk)) groups.set(gk, { label: groupLabel(ea), rows: new Map(), sprintNames: new Set() });
      const g = groups.get(gk);
      if (t === 'sprint') g.sprintNames.add(ea.name);
      entriesOf(ea).forEach(r => {
        const role = roleOf(ea, r);
        if (!role) return;
        if (!g.rows.has(r.student_id)) g.rows.set(r.student_id, { student: r.student, sprint: [], relay: '', md: '', sortHeat: 99, sortLane: 99 });
        const row = g.rows.get(r.student_id);
        if (t === 'sprint') {
          const lane = sprintLane(r);
          row.sprint.push({ name: ea.name, heat: r.heat, lane });
          if (r.heat < row.sortHeat || (r.heat === row.sortHeat && lane < row.sortLane)) { row.sortHeat = r.heat; row.sortLane = lane; }
        } else if (t === 'relay') row.relay = role === 'in' ? `Lane ${relayLane(r.student.house, ea)}` : 'Reserve';
        else row.md = role === 'in' ? `${esc(ea.name)}` : `Reserve`;
      });
    });
    const groupList = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true })).map(([, g]) => g);
    pages = houses.map(h => {
      const sections = groupList.map(g => {
        const rows = [...g.rows.values()].filter(r => r.student.house === h)
          .sort((a, b) => (a.sortHeat - b.sortHeat) || (a.sortLane - b.sortLane) || byName(a.student, b.student));
        if (!rows.length) return '';
        const multi = g.sprintNames.size > 1;
        const body = rows.map(r => {
          const sp = r.sprint.map(s => `${multi ? esc(s.name) + ': ' : ''}Heat ${s.heat}${s.heat === 1 ? '*' : ''} · <b>Lane ${s.lane}</b>`).join('<br>') || '<span class="muted">—</span>';
          return `<tr><td class="name">${nm(r.student)}</td><td class="cls">${esc(r.student.class)}</td><td>${sp}</td><td>${r.relay ? (r.relay === 'Reserve' ? '<span class="muted">Reserve</span>' : `<b>${r.relay}</b>`) : '<span class="muted">—</span>'}</td><td>${r.md ? (r.md === 'Reserve' ? '<span class="muted">Reserve</span>' : r.md) : '<span class="muted">—</span>'}</td></tr>`;
        }).join('');
        return `<div class="block"><div class="block-title">${esc(g.label)} <span class="count">${rows.length}</span></div><table class="cap"><thead><tr><th>Name</th><th>Class</th><th>Sprint</th><th>Relay</th><th>Middle distance</th></tr></thead><tbody>${body}</tbody></table></div>`;
      }).join('');
      return page(`${dot(h)}${esc(h)} — House captain list`, 'Sprint heats & lanes, relays and middle distance · * = championship heat', `Sprint lanes: ${laneKey}<br>Relay lanes change per age group (organiser's list)`, sections || '<p class="muted">No runners.</p>');
    });
  }

  const body = pages.filter(Boolean).join('');
  const css = `
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;background:#fff;color:#1e293b;padding:20px;font-size:11px;-webkit-print-color-adjust:exact;print-color-adjust:exact}
    .page{page-break-after:always;break-after:page}
    .page:last-child{page-break-after:auto;break-after:auto}
    .doc-header{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;border-bottom:3px solid #0ea5e9;padding-bottom:8px;margin-bottom:12px}
    .doc-title{font-size:20px;font-weight:700;color:#0f172a;display:flex;align-items:center;gap:6px}
    .doc-sub{font-size:11px;color:#64748b;margin-top:2px}
    .doc-meta{text-align:right;font-size:10px;color:#475569;line-height:1.5}
    .grid{display:grid;grid-template-columns:1fr 1fr;gap:10px 14px}
    .block{break-inside:avoid;page-break-inside:avoid;margin-bottom:10px}
    .block-title{font-size:12px;font-weight:700;color:#0f172a;margin-bottom:3px;display:flex;align-items:center;gap:6px}
    .tag{font-size:9px;font-weight:700;color:#15803d;background:#dcfce7;border-radius:4px;padding:1px 5px}
    .count{font-size:9px;font-weight:600;color:#64748b;background:#f1f5f9;border-radius:4px;padding:1px 5px}
    table{width:100%;border-collapse:collapse;border:1px solid #cbd5e1}
    th{padding:3px 6px;border:1px solid #cbd5e1;font-size:9px;font-weight:700;color:#475569;text-align:left;background:#f1f5f9;text-transform:uppercase;letter-spacing:.04em}
    td{padding:4px 6px;border:1px solid #e2e8f0;vertical-align:middle}
    td.lane,th.lane{width:34px;text-align:center;font-weight:700}
    td.lane.big{font-size:18px}
    td.name{font-weight:600;color:#0f172a}
    td.house{white-space:nowrap}
    td.cls{color:#64748b;white-space:nowrap}
    td.box,th.box{width:52px}
    tr.empty td{color:#cbd5e1}
    table.relay td{padding:8px 6px}
    table.cap td{padding:3px 6px}
    .dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:5px;vertical-align:middle}
    .doc-title .dot{width:12px;height:12px}
    .muted{color:#94a3b8;font-weight:400}
    .small{font-size:10px;margin-top:3px}
    .reserves{margin-top:8px;font-size:10px;color:#475569}
    @media print{body{padding:0}@page{size:A4;margin:10mm}}
  `;
  const win = window.open('', '_blank', 'width=1000,height=700');
  if (!win) return false;
  win.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${docTitle}</title><style>${css}</style></head><body>${body || '<p style="color:#94a3b8;padding:20px">No runners found.</p>'}</body></html>`);
  win.document.close(); win.focus();
  win.onload = () => win.print();
  return true;
};

// ==========================================
// ATHLETES LIST MODULE — ranked athletes per event activity with selection cutoff
// ==========================================
const AthletesListModule = ({ user, showToast, onBack }) => {
  const [eventActivities, setEventActivities] = useState([]);
  const [selectedEaId, setSelectedEaId]       = useState('');
  const [students, setStudents]               = useState([]);
  const [results, setResults]                 = useState([]);
  const [houseColors, setHouseColors]         = useState({});
  const [houseCount, setHouseCount]           = useState(0);
  const [isLoading, setIsLoading]             = useState(false);

  useEffect(() => {
    const load = async () => {
      setIsLoading(true);
      try {
        const [sel, { data: hcData }] = await Promise.all([
          loadSelectionData(user.school_id),
          supabase.from('school_houses').select('*').eq('school_id', user.school_id),
        ]);
        const eaData = sel.eventActivities;
        setEventActivities(eaData);
        setStudents(sel.students);
        setResults(sel.results);
        const map = {};
        (hcData || []).forEach(h => { map[h.house_name] = h.house_color; });
        setHouseColors(map);
        setHouseCount((hcData || []).length);
        if (eaData?.length) setSelectedEaId(eaData[0].id);
      } catch (e) { if (showToast) showToast('Failed to load athletes data', 'error'); }
      finally { setIsLoading(false); }
    };
    load();
  }, [user]);

  const selectedEa = React.useMemo(() => (eventActivities || []).find(ea => ea.id === selectedEaId), [eventActivities, selectedEaId]);

  const studentMap = React.useMemo(() => {
    const m = {};
    (students || []).forEach(s => { m[s.id] = s; });
    return m;
  }, [students]);

  const isRelayEa = isRelayEaOf(selectedEa);
  const perHouseLimit = isRelayEa
    ? (selectedEa?.participants_per_house || 4)
    : (selectedEa?.participants_per_house || null);
  const isTrackEa = isTrackEaOf(selectedEa);

  // Same selection the print and the sports day entry roster use
  const selections = React.useMemo(
    () => computeSelections(eventActivities, students, results),
    [eventActivities, students, results]);
  const rankedAthletesWithSelection = selections[selectedEaId] || [];
  const rankedAthletes = rankedAthletesWithSelection;

  const selectClass = "px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-xl text-sm bg-white dark:bg-slate-700 dark:text-white outline-none focus:ring-2 focus:ring-sky-500";

  return (
    <div className="space-y-4">
      <style>{`@media print { .hide-on-print { display: none !important; } }`}</style>
      <div className="flex items-center gap-3 hide-on-print">
        <button onClick={onBack} className="p-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300">
          <ChevronLeft size={18}/>
        </button>
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white">Athletes List</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">Top athletes per event activity, ranked by trial result</p>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <button onClick={() => {
            // Compute ranked + selected athletes for every EA
            const escHtml = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
            const eaAthletes = selections;
            // Build class sections
            // Grade 3 classes (e.g. "3.1") don't compete, so they're left off the class lists
            const allClasses = [...new Set((students||[]).map(s => s.class||'No Class'))].filter(c => !/^3\b/.test(c)).sort();
            const sections = allClasses.map((cls, ci) => {
              const classStudents = (students||[]).filter(s => (s.class||'No Class') === cls);
              // All events matching any student's age group in this class (gender handled per-student in cell lookup)
              // Also include any event a class student is ranked in — U13s compete in "U14 (Open)" with no U13 event of their own
              const classAgeGroups = new Set(classStudents.map(s => normAg(s.age_group)).filter(Boolean));
              const classIds = new Set(classStudents.map(s => s.id));
              const relevantEas = (eventActivities||[]).filter(ea => classAgeGroups.has(normAg(ea.age_group)) || eaAthletes[ea.id]?.some(r => classIds.has(r.student_id)));
              if (relevantEas.length === 0) return '';
              const pb = ci < allClasses.length - 1 ? ' page-break' : '';
              const selectedCount = classStudents.filter(s => relevantEas.some(ea => eaAthletes[ea.id]?.find(r => r.student_id === s.id && r.selected))).length;
              // Group EAs by event name — one column per event, age group shown in cell
              const eaGroupNames = [...new Set(relevantEas.map(ea => ea.name))];
              const eaByName = {};
              relevantEas.forEach(ea => { if (!eaByName[ea.name]) eaByName[ea.name] = []; eaByName[ea.name].push(ea); });
              const abbrevAg = ag => ag ? ag.replace(/under\s*/i, 'U').replace(/\s*(boys|girls|male|female)/i, '') : '';
              const headers = eaGroupNames.map(name => `<th class="grp-col" style="max-width:72px;word-break:break-word">${escHtml(name)}</th>`).join('');
              const groupedRows = classStudents.map(student => {
                // Show student if: they have a heat in a sprint, OR they're selected/reserve in any field/middle event
                const inAny = eaGroupNames.some(name => {
                  const easForName = eaByName[name] || [];
                  return easForName.some(ea => {
                    const entry = eaAthletes[ea.id]?.find(r => r.student_id === student.id);
                    if (!entry) return false;
                    const isRelayEaInAny = /relay/i.test(ea.name || '');
                    const isTrk = !isRelayEaInAny && (ea.activity_type === 'track' || (!ea.activity_type && ea.unit === 'seconds'));
                    if (isTrk) return entry.heat != null; // everyone with a heat
                    const isRes = ea.participants_per_house && entry.houseRank === ea.participants_per_house + 1;
                    return entry.selected || isRes;
                  });
                });
                if (!inAny) return '';
                const eventCells = eaGroupNames.map(name => {
                  const easForName = eaByName[name] || [];
                  let entry = null, ea = null;
                  for (const e of easForName) { const found = eaAthletes[e.id]?.find(r => r.student_id === student.id); if (found) { entry = found; ea = e; break; } }
                  if (!entry) return `<td class="tick na">—</td>`;
                  const ag = escHtml(abbrevAg(ea.age_group));
                  const isRelayEaCell = /relay/i.test(ea.name || '');
                  const isTrackEa = !isRelayEaCell && (ea.activity_type === 'track' || (!ea.activity_type && ea.unit === 'seconds'));
                  const isReserve = !isTrackEa && !isRelayEaCell && ea.participants_per_house && entry.houseRank === ea.participants_per_house + 1;
                  if (isTrackEa && entry.heat) {
                    const cls2 = entry.heat === 1 ? 'heat champ' : 'heat other';
                    return `<td class="tick ${cls2}"><div>H${entry.heat}${ag?' <span style="font-size:8px;opacity:0.75">'+ag+'</span>':''}</div></td>`;
                  }
                  if (isReserve) {
                    const hRes = escHtml((entry.student?.house||'').toUpperCase());
                    return `<td class="tick reserve"><div>${hRes} RES${ag?' <span style="font-size:8px;opacity:0.75">'+ag+'</span>':''}</div></td>`;
                  }
                  if (!entry.selected) return `<td class="tick na">—</td>`;
                  const h2 = escHtml((entry.student?.house||'').toUpperCase());
                  const houseLabel = h2;
                  return `<td class="tick done"><div>${houseLabel}${ag?' <span style="font-size:8px;opacity:0.75">'+ag+'</span>':''}</div></td>`;
                }).join('');
                return `<tr><td class="name-col">${escHtml(student.last_name)}, ${escHtml(student.first_name)}</td><td class="grp-col" style="text-align:center;color:#64748b;font-size:10px">${escHtml(student.house||'—')}</td>${eventCells}</tr>`;
              }).filter(Boolean).join('');
              return `<div class="class-block${pb}"><div class="class-header"><span class="class-name">${escHtml(cls)}</span><span class="class-count">${selectedCount} student${selectedCount!==1?'s':''} selected across ${eaGroupNames.length} event${eaGroupNames.length!==1?'s':''}</span></div><table><thead><tr><th class="name-col">Student</th><th class="grp-col">House</th>${headers}</tr></thead><tbody>${groupedRows}</tbody></table><p class="legend">Green H1 = championship heat &nbsp;·&nbsp; Grey H2+ = other heat &nbsp;·&nbsp; Green house name = selected &nbsp;·&nbsp; Amber RES = reserve &nbsp;·&nbsp; — = not in this event</p></div>`;
            }).filter(Boolean).join('');
            const win = window.open('', '_blank', 'width=1000,height=700');
            if (!win) return;
            const printDate = new Date().toLocaleDateString('en-GB',{day:'numeric',month:'long',year:'numeric'});
            const css = `
              *{box-sizing:border-box;margin:0;padding:0}
              body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;background:#fff;color:#1e293b;padding:24px;font-size:11px}
              .doc-header{display:flex;align-items:flex-end;justify-content:space-between;border-bottom:3px solid #f59e0b;padding-bottom:10px;margin-bottom:20px}
              .doc-title{font-size:20px;font-weight:700;color:#0f172a;letter-spacing:-0.3px}
              .doc-sub{font-size:11px;color:#64748b;margin-top:2px}
              .doc-meta{text-align:right;font-size:10px;color:#94a3b8}
              .class-block{margin-bottom:16px}
              .class-header{display:flex;align-items:center;gap:10px;background:linear-gradient(90deg,#d97706 0%,#f59e0b 100%);color:#fff;padding:7px 12px;border-radius:6px 6px 0 0}
              .class-name{font-size:13px;font-weight:700;letter-spacing:0.2px}
              .class-count{font-size:10px;opacity:0.9;margin-left:auto}
              table{width:100%;border-collapse:collapse;border:1px solid #e2e8f0;border-top:none}
              thead tr{background:#f8fafc}
              th{padding:5px 7px;border:1px solid #e2e8f0;font-size:9.5px;font-weight:600;color:#475569;text-align:center;vertical-align:bottom;line-height:1.3}
              th.name-col{text-align:left;min-width:110px}
              th.grp-col{min-width:46px}
              td{padding:4px 7px;border:1px solid #e8edf2;vertical-align:middle}
              tr:nth-child(even) td{background:#f8fafc}
              td.name-col{font-weight:600;white-space:nowrap;color:#0f172a}
              td.grp-col{text-align:center;color:#64748b;font-size:10px}
              td.tick{text-align:center;vertical-align:middle}
              td.tick.done{background:#dcfce7;color:#15803d;font-weight:700}
              td.tick.miss{background:#fff;color:#94a3b8}
              td.tick.na{background:#f8fafc;color:#cbd5e1}
              td.tick.heat.champ{background:#dcfce7;color:#15803d;font-weight:700}
              td.tick.heat.other{background:#f1f5f9;color:#64748b;font-weight:600}
              td.tick.reserve{background:#fef3c7;color:#b45309;font-weight:700}
              .legend{font-size:9px;color:#94a3b8;margin:5px 0 0;padding:0 2px}
              @media print{
                body{padding:10px}
                .page-break{page-break-after:always}
                @page{margin:12mm 10mm}
              }
            `;
            win.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Athletes by Class</title><style>${css}</style></head><body><div class="doc-header"><div><div class="doc-title">Athletes List</div><div class="doc-sub">Sports Day — by Class</div></div><div class="doc-meta">Printed ${printDate}</div></div>${sections || '<p style="color:#94a3b8;padding:20px">No athlete data found.</p>'}</body></html>`);
            win.document.close(); win.focus();
            win.onload = () => win.print();
          }} className="flex items-center gap-2 px-4 py-2 bg-emerald-500 hover:bg-emerald-600 text-white rounded-xl text-sm font-semibold transition-colors">
            <Printer size={15}/> Print by Class
          </button>
          <button onClick={() => window.print()} className="flex items-center gap-2 px-4 py-2 bg-sky-500 hover:bg-sky-600 text-white rounded-xl text-sm font-semibold transition-colors">
            <Printer size={15}/> Print
          </button>
        </div>
      </div>

      <div className="flex items-center gap-2 flex-wrap hide-on-print p-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50">
        <span className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mr-1">Race sheets</span>
        {[['sprint', 'Sprints'], ['relay', 'Relays'], ['md', 'Middle distance'], ['captains', 'House captains']].map(([k, label]) => (
          <button key={k} disabled={isLoading} onClick={() => {
            if (!printRaceSheets(k, { eventActivities, students, selections, houseColors }) && showToast) showToast('Allow pop-ups to print', 'error');
          }} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-semibold bg-white dark:bg-slate-700 border border-slate-200 dark:border-slate-600 text-slate-700 dark:text-slate-200 hover:bg-sky-50 hover:border-sky-300 dark:hover:bg-slate-600 disabled:opacity-50 transition-colors">
            <Printer size={14}/> {label}
          </button>
        ))}
      </div>

      <div className="flex gap-2 flex-wrap hide-on-print">
        <select value={selectedEaId} onChange={e => setSelectedEaId(e.target.value)} className={selectClass}>
          <option value="">— Select event activity —</option>
          {(eventActivities || []).map(ea => (
            <option key={ea.id} value={ea.id}>{ea.name} — {ea.age_group} {ea.gender}</option>
          ))}
        </select>
      </div>

      {isLoading ? (
        <div className="flex justify-center py-16"><Loader2 className="animate-spin text-slate-300" size={28}/></div>
      ) : !selectedEa ? (
        <div className="text-center py-16 text-slate-400">
          <Trophy size={40} className="mx-auto mb-3 opacity-30"/>
          <p className="font-semibold">Select an event activity to view the athletes list</p>
        </div>
      ) : (
        <Card className="!p-0 overflow-hidden">
          <div className="px-5 py-3.5 bg-gradient-to-r from-slate-800 to-slate-700 dark:from-slate-700 dark:to-slate-600 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Trophy size={15} className="text-amber-400"/>
              <span className="font-bold text-white text-sm">{selectedEa.name} — {selectedEa.age_group} {selectedEa.gender}</span>
            </div>
            <div className="flex items-center gap-3">
              {perHouseLimit && houseCount > 0 && <span className="text-xs text-amber-300">{perHouseLimit * houseCount} spots ({perHouseLimit}/house × {houseCount} houses)</span>}
              <span className="text-sm text-slate-400">{rankedAthletes.length} athlete{rankedAthletes.length !== 1 ? 's' : ''}</span>
            </div>
          </div>
          {rankedAthletes.length === 0 ? (
            <div className="text-center py-10 text-slate-400 text-sm">No trial results found for this event activity.</div>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-700/50">
              {rankedAthletesWithSelection.map((r, idx) => {
                const isReserve = !isTrackEa && perHouseLimit && r.houseRank === perHouseLimit + 1;
                const isFaded = !isTrackEa && r.selected === false && !isReserve;
                return (
                <div key={r.student_id} className={`flex items-center gap-3 px-5 py-3 ${isFaded ? 'opacity-40' : ''}`}>
                  <span className="w-7 text-center font-bold text-slate-400 text-sm font-mono">{idx + 1}</span>
                  <div className="flex-1 min-w-0">
                    <p className="font-semibold text-slate-900 dark:text-white">{r.student.last_name}, {r.student.first_name}</p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">{r.student.class}</p>
                  </div>
                  <div className="flex items-center gap-2 flex-shrink-0">
                    <span className={`inline-block w-2 h-2 rounded-full ${getHouseColor(r.student.house, houseColors)}`}/>
                    <span className="text-xs text-slate-500 dark:text-slate-400 w-20 truncate">{r.student.house || '—'}</span>
                    {(isTrackEa || isRelayEa || perHouseLimit) && (
                      <span className={`text-xs font-semibold px-1.5 py-0.5 rounded min-w-[36px] text-center ${
                        isTrackEa
                          ? r.heat === 1 ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-400'
                                         : 'bg-slate-100 text-slate-500 dark:bg-slate-700 dark:text-slate-400'
                          : isRelayEa ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-400'
                          : isReserve ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-400'
                          : r.selected ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-400'
                                       : 'bg-slate-100 text-slate-400 dark:bg-slate-700'
                      }`}>
                        {(() => { const h = (r.student?.house||'').toUpperCase(); return isTrackEa ? `H${r.heat}` : isReserve ? `${h} RES` : (isRelayEa || r.selected) ? `${h} #${r.houseRank}` : `#${r.houseRank}`; })()}
                      </span>
                    )}
                  </div>
                  <span className="font-bold font-mono text-slate-800 dark:text-slate-200 text-sm">
                    {r.result_value !== null && r.result_value !== undefined ? r.result_value : '—'}{(r.unit || selectedEa.unit) ? ` ${r.unit || selectedEa.unit}` : ''}
                  </span>
                </div>
                );
              })}
            </div>
          )}
        </Card>
      )}
      <p className="text-xs text-slate-400 hide-on-print">
        {rankedAthletes.length} athletes listed · sorted by {(selectedEa?.activity_type === 'track' || selectedEa?.activity_type === 'long_distance') ? 'best (lowest)' : selectedEa?.higher_is_better !== false ? 'best (highest)' : 'best (lowest)'} result
        {perHouseLimit ? ` · top ${perHouseLimit} per house selected` : ''}
      </p>
    </div>
  );
};

// ==========================================
// FIX: Passes showToast to StudentDirectoryModule
// ==========================================

const OrganiserDashboard = ({ user, currentView, setCurrentView, showToast, onFlagsChange }) => {
  const [studentCount, setStudentCount] = useState(0);
  const [staffCount, setStaffCount]     = useState(0);
  const [houseCount, setHouseCount]     = useState(0);
  const [eventCount, setEventCount]     = useState(0);
  const [trialCount, setTrialCount]     = useState(0);
  const [isLoadingCount, setIsLoadingCount] = useState(true);

  useEffect(() => {
    const fetchStats = async () => {
      if (!user?.school_id) return;
      setIsLoadingCount(true);
      try {
        const [{ count: sC }, { count: eC }, { count: tC }, { count: stC }, { count: hC }] = await Promise.all([
          supabase.from('students').select('*', { count: 'exact', head: true }).eq('school_id', user.school_id),
          supabase.from('events').select('*', { count: 'exact', head: true }).eq('school_id', user.school_id),
          supabase.from('trials').select('*', { count: 'exact', head: true }).eq('school_id', user.school_id),
          supabase.from('users').select('*', { count: 'exact', head: true }).eq('school_id', user.school_id).eq('role', 'staff'),
          supabase.from('school_houses').select('*', { count: 'exact', head: true }).eq('school_id', user.school_id),
        ]);
        setStudentCount(sC || 0); setEventCount(eC || 0); setTrialCount(tC || 0); setStaffCount(stC || 0); setHouseCount(hC || 0);
      } catch (e) { console.error('Error fetching stats:', e); } finally { setIsLoadingCount(false); }
    };
    if (currentView === 'dashboard') fetchStats();
  }, [user, currentView]);

  if (currentView === 'import')    return <PageTransition keyProp="import"><DataImportModule onBack={() => setCurrentView('dashboard')} user={user} showToast={showToast}/></PageTransition>;
  if (currentView === 'planning')  return <PageTransition keyProp="planning"><PlanningModule user={user} showToast={showToast} defaultTab="events"/></PageTransition>;
  if (currentView === 'trials')    return <PageTransition keyProp="trials"><OrganiserTrialsModule user={user} showToast={showToast}/></PageTransition>;
  if (currentView === 'students')  return <PageTransition keyProp="students"><StudentDirectoryModule user={user} showToast={showToast} onNavigateToImport={() => setCurrentView('import')}/></PageTransition>;
  if (currentView === 'standings') return <PageTransition keyProp="standings"><LiveStandingsModule user={user} showToast={showToast}/></PageTransition>;
  if (currentView === 'trophies')  return <TrophiesModule user={user} showToast={showToast}/>;
  if (currentView === 'houses')    return <PageTransition keyProp="houses"><HouseSetupModule onBack={() => setCurrentView('dashboard')} user={user} showToast={showToast}/></PageTransition>;
  if (currentView === 'records')   return <PageTransition keyProp="records"><RecordBoardModule user={user} showToast={showToast}/></PageTransition>;
  if (currentView === 'flags')      return <PageTransition keyProp="flags"><FlagsModule user={user} showToast={showToast} onCountChange={onFlagsChange}/></PageTransition>;
  if (currentView === 'checklist')  return <PageTransition keyProp="checklist"><ChecklistModule user={user} showToast={showToast} onBack={() => setCurrentView('dashboard')}/></PageTransition>;
  if (currentView === 'athletes')   return <PageTransition keyProp="athletes"><AthletesListModule user={user} showToast={showToast} onBack={() => setCurrentView('dashboard')}/></PageTransition>;

  const setupSteps = [
    { label: 'Add staff accounts',    desc: 'Give staff login access to enter results',   view: 'students',    done: staffCount > 0,  icon: UserPlus },
    { label: 'Import class lists',    desc: 'Upload your student CSV to get started',      view: 'import',      done: studentCount > 0, icon: Users },
    { label: 'Set up houses',         desc: 'Assign colours to your school houses',        view: 'houses',      done: houseCount > 0,  icon: Palette },
    { label: 'Create an event',       desc: 'Build your sports day with activities',       view: 'planning', done: eventCount > 0,  icon: Calendar },
  ];
  const setupDone = setupSteps.filter(s => s.done).length;
  const allDone   = setupDone === setupSteps.length;

  return (
    <PageTransition keyProp="dashboard">
    <div className="space-y-6">
      {/* Welcome banner */}
      <div className="relative overflow-hidden bg-gradient-to-br from-sky-500 via-sky-500 to-blue-600 rounded-2xl p-6 text-white shadow-lg shadow-sky-200/50 dark:shadow-sky-900/30">
        <div className="absolute top-0 right-0 w-64 h-64 bg-white/5 rounded-full -translate-y-24 translate-x-24"/>
        <div className="absolute bottom-0 right-16 w-32 h-32 bg-white/5 rounded-full translate-y-12"/>
        <div className="relative">
          <p className="text-sky-100 text-sm font-medium mb-1">Welcome back</p>
          <h1 className="text-2xl font-black">{user.first_name} 👋</h1>
          <p className="text-sky-100 text-sm mt-1">Here's your sports day at a glance.</p>
        </div>
      </div>

      {/* Stats */}
      <motion.div className="grid grid-cols-1 md:grid-cols-3 gap-4" variants={staggerContainer} initial="initial" animate="animate">
        {isLoadingCount ? (
          <div className="col-span-3 flex justify-center py-8"><Loader2 className="animate-spin text-slate-300" size={28}/></div>
        ) : (
          <>
            <StatCard icon={Users}    label="Imported Students" value={studentCount} color="sky"/>
            <StatCard icon={Trophy}   label="Total Events"      value={eventCount}   color="amber"/>
            <StatCard icon={Activity} label="Active Trials"     value={trialCount}   color="purple"/>
          </>
        )}
      </motion.div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Getting started checklist */}
        {!allDone && (
          <div className="lg:col-span-2">
            <Card>
              <div className="flex items-center justify-between mb-4">
                <div>
                  <h2 className="font-bold text-slate-900 dark:text-white">Getting Started</h2>
                  <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">Complete these steps before your first event</p>
                </div>
                <span className="text-sm font-bold text-sky-600 dark:text-sky-400">{setupDone}/{setupSteps.length} done</span>
              </div>
              {/* Progress bar */}
              <div className="w-full bg-slate-100 dark:bg-slate-700 rounded-full h-1.5 mb-5">
                <div className="bg-sky-500 h-1.5 rounded-full transition-all" style={{ width: `${(setupDone / setupSteps.length) * 100}%` }}/>
              </div>
              <div className="space-y-3">
                {setupSteps.map(({ label, desc, view, done, icon: Icon }) => (
                  <button key={view} onClick={() => setCurrentView(view)}
                    className={`w-full flex items-center gap-4 p-3.5 rounded-xl border text-left transition-all group ${done ? 'border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-900/20' : 'border-slate-200 dark:border-slate-600 hover:border-sky-300 hover:bg-sky-50 dark:hover:border-sky-700 dark:hover:bg-sky-900/20'}`}>
                    <div className={`w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0 ${done ? 'bg-emerald-500' : 'bg-slate-100 dark:bg-slate-700 group-hover:bg-sky-100 dark:group-hover:bg-sky-900/40'}`}>
                      {done
                        ? <CheckCircle2 size={16} className="text-white"/>
                        : <Icon size={16} className="text-slate-500 dark:text-slate-400 group-hover:text-sky-600"/>}
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className={`text-sm font-semibold ${done ? 'line-through text-slate-400 dark:text-slate-500' : 'text-slate-800 dark:text-slate-200'}`}>{label}</p>
                      <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{desc}</p>
                    </div>
                    {!done && <ChevronDown size={16} className="-rotate-90 text-slate-400 group-hover:text-sky-500 flex-shrink-0"/>}
                  </button>
                ))}
              </div>
            </Card>
          </div>
        )}

        {/* Quick Actions */}
        <div className={allDone ? 'lg:col-span-3' : ''}>
          <h2 className="text-sm font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider mb-3">Quick Actions</h2>
          <div className={`grid gap-3 ${allDone ? 'grid-cols-2 lg:grid-cols-4' : 'grid-cols-1 sm:grid-cols-2'}`}>
            {[
              { label: 'Upload Class Lists', icon: Users,     view: 'import'      },
              { label: 'Manage Events',      icon: Settings,  view: 'planning' },
              { label: 'Manage Houses',      icon: Palette,   view: 'houses'      },
              { label: 'Live Standings',     icon: Trophy,    view: 'standings'   },
            ].map(({ label, icon: Icon, view }) => (
              <button key={view} onClick={() => setCurrentView(view)}
                className="flex items-center gap-3 p-4 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:border-sky-300 dark:hover:border-sky-700 hover:bg-sky-50 dark:hover:bg-sky-900/20 text-left transition-all group">
                <div className="w-9 h-9 rounded-xl bg-sky-50 dark:bg-sky-900/30 flex items-center justify-center group-hover:bg-sky-100 dark:group-hover:bg-sky-900/50 transition-colors">
                  <Icon size={18} className="text-sky-500"/>
                </div>
                <span className="font-semibold text-sm text-slate-700 dark:text-slate-300">{label}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
    </PageTransition>
  );
};

// ==========================================
// 11. STAFF DATA ENTRY PORTAL
// FIX: Replaced hidden/block toggle with proper conditional rendering
//      so only one component is mounted at a time.
// ==========================================

const StaffDashboard = ({ user, showToast, defaultMode }) => {
  const [selectedActivity, setSelectedActivity] = useState(null);
  const [houseColors, setHouseColors]           = useState({});
  const [schoolRecords, setSchoolRecords]       = useState([]);
  const [returnCount, setReturnCount]           = useState(0);

  const fetchGlobals = useCallback(async () => {
    try {
      const { data: hcData } = await supabase.from('school_houses').select('*').eq('school_id', user.school_id);
      const map = {};
      (hcData || []).forEach(h => { map[h.house_name] = h.house_color; });
      setHouseColors(map);
      const { data: rData } = await supabase.from('event_records').select('*').eq('school_id', user.school_id);
      if (rData) setSchoolRecords(rData);
    } catch (e) {}
  }, [user]);

  useEffect(() => {
    if (user?.school_id) fetchGlobals();
  }, [user, fetchGlobals]);

  // FIX: Conditional rendering — only one child is mounted at a time
  if (selectedActivity) {
    return (
      <StaffScoringView
        user={user}
        showToast={showToast}
        activity={selectedActivity}
        houseColors={houseColors}
        schoolRecords={schoolRecords}
        onClose={() => { setSelectedActivity(null); setReturnCount(c => c + 1); }}
        refreshRecords={fetchGlobals}
      />
    );
  }

  return (
    <StaffDashboardMenu
      user={user}
      showToast={showToast}
      houseColors={houseColors}
      schoolRecords={schoolRecords}
      onSelectActivity={(act) => setSelectedActivity(act)}
      defaultMode={defaultMode}
      returnCount={returnCount}
    />
  );
};

// --- STAFF DASHBOARD: MENU ---
const StaffDashboardMenu = ({ user, showToast, houseColors, schoolRecords, onSelectActivity, defaultMode, returnCount }) => {
  const [mode, setMode]                         = useState(defaultMode || 'events');
  const trialsLocked = defaultMode === 'trials';
  const [allEvents, setAllEvents]               = useState([]);
  const [assignedActivities, setAssignedActivities] = useState([]);
  const [selectedEventId, setSelectedEventId]   = useState(() => localStorage.getItem('sdp-staff-event') || '');
  const [allTrials, setAllTrials]               = useState([]);
  const [selectedTrialId, setSelectedTrialId]   = useState('');
  const [trialFilters, setTrialFilters]         = useState({ ageGroup: 'All', className: '', house: 'All', gender: 'All', customActivityName: '', unit: 'seconds', scoringMode: 'standard', numAttempts: 3, heights: [], eventActivityId: null });
  const [trialEventActivities, setTrialEventActivities] = useState([]);
  const [newHeightInput, setNewHeightInput]     = useState('');
  const [trialHistory, setTrialHistory]         = useState([]);
  const [isLoading, setIsLoading]               = useState(false);
  const [modalConfig, setModalConfig]           = useState({ isOpen: false, type: null, payload: null });
  const [editingHistory, setEditingHistory]     = useState(null);
  const [resultCounts, setResultCounts]         = useState({});
  const [linkingItem, setLinkingItem]           = useState(null); // history item currently being linked
  const [houseRankings, setHouseRankings]       = useState({ isOpen: false, item: null, data: null, loading: false });
  const [editingUnit, setEditingUnit]           = useState(null); // activity_name being unit-edited

  useEffect(() => {
    const fetchContexts = async () => {
      try {
        const { data: eData } = await supabase.from('events').select('id, name, event_date, is_active, is_locked, staff_see_all').eq('school_id', user.school_id).order('event_date', { ascending: false });
        if (eData && eData.length > 0) {
          setAllEvents(eData);
          const saved = localStorage.getItem('sdp-staff-event');
          const preferred = eData.find(e => e.id === saved) || eData.find(e => e.is_active) || eData[0];
          setSelectedEventId(preferred.id);
          localStorage.setItem('sdp-staff-event', preferred.id);
        } else {
          setSelectedEventId('');
          setIsLoading(false);
        }
        const { data: tData } = await supabase.from('trials').select('id, name, trial_date').eq('school_id', user.school_id).order('trial_date', { ascending: false });
        if (tData && tData.length > 0) { setAllTrials(tData); setSelectedTrialId(tData[0].id); }
      } catch (e) { console.error('Error fetching contexts:', e); showToast('Failed to load events', 'error'); }
    };
    if (user?.school_id) fetchContexts();
  }, [user]);

  const refreshResultCounts = useCallback(async (activities) => {
    if (!activities || activities.length === 0) return;
    const { data } = await fetchAllRows('event_results', 'event_activity_id', ['event_activity_id', 'student_id'],
      q => q.in('event_activity_id', activities.map(a => a.id)));
    const counts = {};
    (data || []).forEach(r => { counts[r.event_activity_id] = (counts[r.event_activity_id] || 0) + 1; });
    setResultCounts(counts);
  }, []);

  useEffect(() => {
    if (mode !== 'events' || !selectedEventId) return;
    // Wait for the event's settings: without staff_see_all we can't tell whether to filter, and
    // showing everything first made every activity flash up before the staff member's own appeared
    const eventMeta = allEvents.find(e => e.id === selectedEventId);
    if (!eventMeta) { setIsLoading(true); return; }
    let cancelled = false; // a newer load replaces this one, so an older unfiltered list can't land last
    const fetchActivities = async () => {
      setIsLoading(true);
      try {
        const { data, error } = await supabase.from('event_activities').select('*').eq('event_id', selectedEventId);
        if (error) throw error;
        let visible = data || [];
        if (!eventMeta.staff_see_all && user.role !== 'organiser') {
          const { data: assignData, error: assignErr } = await supabase.from('activity_assignments').select('event_activity_id').eq('staff_id', user.id);
          if (assignErr) throw assignErr;
          const assignedIds = new Set((assignData || []).map(a => a.event_activity_id));
          visible = visible.filter(a => assignedIds.has(a.id));
        }
        if (cancelled) return;
        const ageNum = ag => parseInt((ag || '').match(/\d+/)?.[0] || '999', 10);
        const genderOrder = g => /^(boys|male)/i.test(g || '') ? 0 : /^(girls|female)/i.test(g || '') ? 1 : 2;
        visible = [...visible].sort((a, b) =>
          ageNum(a.age_group) - ageNum(b.age_group) || genderOrder(a.gender) - genderOrder(b.gender) || (a.name || '').localeCompare(b.name || ''));
        setAssignedActivities(visible);
        await refreshResultCounts(visible);
      } catch (e) { console.error(e); if (!cancelled) showToast('Failed to load activities', 'error'); } finally { if (!cancelled) setIsLoading(false); }
    };
    fetchActivities();
    return () => { cancelled = true; };
  }, [selectedEventId, mode, refreshResultCounts, allEvents]);

  // Refresh result counts when returning from scoring view
  useEffect(() => {
    if (!returnCount || assignedActivities.length === 0) return;
    refreshResultCounts(assignedActivities);
  }, [returnCount]);

  useEffect(() => {
    if (!selectedEventId) return;
    const channel = supabase.channel(`event-lock-${selectedEventId}`)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'events', filter: `id=eq.${selectedEventId}` }, (payload) => {
        setAllEvents(prev => prev.map(e => e.id === selectedEventId ? { ...e, ...payload.new } : e));
      })
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [selectedEventId]);

  // FIX: Wrap fetchHistory in useCallback with selectedTrialId as dep
  // to avoid a stale closure when called from openHistorySession or handleStartTrial
  const fetchHistory = useCallback(async () => {
    if (!selectedTrialId) return;
    try {
      const [{ data: counts, error: rpcErr }, { data: sessions }] = await Promise.all([
        supabase.rpc('get_trial_activity_counts', { p_trial_id: selectedTrialId }),
        supabase.from('trial_activity_sessions').select('activity_name, unit, filters_json, scoring_mode, num_attempts, heights_json, is_complete, event_activity_id').eq('trial_id', selectedTrialId),
      ]);
      const sessionMap = {};
      (sessions || []).forEach(s => {
        sessionMap[s.activity_name] = {
          ...(s.filters_json || {}),
          scoringMode: s.scoring_mode || 'standard',
          numAttempts: s.num_attempts || 3,
          heights: s.heights_json || [],
          isComplete: s.is_complete || false,
          eventActivityId: s.event_activity_id || null,
        };
      });
      if (rpcErr) console.error('get_trial_activity_counts error:', rpcErr);
      setTrialHistory((counts || []).map(({ activity_name, unit, student_count }) => ({
        name: activity_name,
        unit,
        count: Number(student_count),
        savedFilters: sessionMap[activity_name] || null,
        isComplete: sessionMap[activity_name]?.isComplete || false,
      })).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })));
    } catch (e) { console.error('History fetch error', e); }
  }, [selectedTrialId]);

  useEffect(() => {
    if (mode === 'trials' && selectedTrialId) fetchHistory();
  }, [selectedTrialId, mode, fetchHistory]);

  // Load event activities for the trial event-link picker
  useEffect(() => {
    if (mode !== 'trials' || !selectedEventId) return;
    supabase.from('event_activities').select('id, name, age_group, gender, unit').eq('event_id', selectedEventId)
      .then(({ data, error }) => { if (!error) setTrialEventActivities(data || []); });
  }, [mode, selectedEventId]);

  // Sorted event activities: by age group numerically, then name, then gender
  const sortedTrialEventActivities = React.useMemo(() => {
    const ageOrder = ['U10','U11','U12','U13','U14','U15','U16','U17','U18','U19','Open'];
    return [...trialEventActivities].sort((a, b) => {
      const ai = ageOrder.indexOf(a.age_group), bi = ageOrder.indexOf(b.age_group);
      const ageDiff = (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
      if (ageDiff !== 0) return ageDiff;
      const nameDiff = (a.name || '').localeCompare(b.name || '');
      if (nameDiff !== 0) return nameDiff;
      return (a.gender || '').localeCompare(b.gender || '');
    });
  }, [trialEventActivities]);

  // IDs already linked to a history session — excluded from link picker to prevent double-linking
  const linkedEaIds = React.useMemo(() => {
    const s = new Set();
    trialHistory.forEach(h => { if (h.savedFilters?.eventActivityId) s.add(h.savedFilters.eventActivityId); });
    return s;
  }, [trialHistory]);

  const handleStartTrial = () => {
    if (!trialFilters.customActivityName) { showToast('Please provide an activity name (e.g., 100m Sprint).', 'error'); return; }
    const t = allTrials.find(t => t.id === selectedTrialId);
    onSelectActivity({ isTrial: true, trialData: t, filters: { ...trialFilters, customActivityName: trialFilters.customActivityName.trim() }, refreshHistoryCallback: fetchHistory });
  };

  const openHistorySession = (item) => {
    // Use filters saved to DB when this activity was last saved — so the exact
    // same roster loads automatically. Falls back to current UI filters if
    // this activity predates the schema change.
    const restoredFilters = item.savedFilters
      ? {
          ageGroup: item.savedFilters.ageGroup || 'All',
          gender: item.savedFilters.gender || 'All',
          house: item.savedFilters.house || 'All',
          className: item.savedFilters.className || '',
          scoringMode: item.savedFilters.scoringMode || 'standard',
          numAttempts: item.savedFilters.numAttempts || 3,
          heights: item.savedFilters.heights || [],
          eventActivityId: item.savedFilters.eventActivityId || null,
        }
      : {
          ageGroup: trialFilters.ageGroup, gender: trialFilters.gender,
          house: trialFilters.house, className: trialFilters.className,
          scoringMode: trialFilters.scoringMode, numAttempts: trialFilters.numAttempts,
          heights: trialFilters.heights, eventActivityId: trialFilters.eventActivityId,
        };
    const filters = { ...restoredFilters, customActivityName: item.name, unit: item.unit };
    const t = allTrials.find(t => t.id === selectedTrialId);
    onSelectActivity({ isTrial: true, trialData: t, filters, isHistory: true, refreshHistoryCallback: fetchHistory });
  };

  const toggleHistoryComplete = async (item) => {
    const newVal = !item.isComplete;
    setTrialHistory(prev => prev.map(h => h.name === item.name ? { ...h, isComplete: newVal } : h));
    await supabase.from('trial_activity_sessions')
      .update({ is_complete: newVal })
      .eq('trial_id', selectedTrialId)
      .eq('activity_name', item.name);
  };

  const saveLinkHistorySession = async (item, eaId) => {
    if (!eaId) return;
    try {
      await supabase.from('trial_activity_sessions')
        .update({ event_activity_id: eaId })
        .eq('trial_id', selectedTrialId)
        .eq('activity_name', item.name);
      setTrialHistory(prev => prev.map(h => h.name === item.name
        ? { ...h, savedFilters: { ...(h.savedFilters || {}), eventActivityId: eaId } }
        : h
      ));
      setLinkingItem(null);
      const ea = trialEventActivities.find(a => a.id === eaId);
      showToast(`Linked to "${ea?.name || 'event activity'}"`, 'success');
    } catch (e) { showToast('Failed to save link', 'error'); }
  };

  const fetchHouseRankings = async (item) => {
    setHouseRankings({ isOpen: true, item, data: null, loading: true });
    try {
      const [{ data: results }, { data: studentRows }] = await Promise.all([
        supabase.from('trial_results').select('student_id, result_value, unit').eq('trial_id', selectedTrialId).eq('activity_name', item.name),
        supabase.from('students').select('id, first_name, last_name, house').eq('school_id', user.school_id),
      ]);
      const studentMap = {};
      (studentRows || []).forEach(s => { studentMap[s.id] = s; });
      const lowerIsBetter = item.unit === 'seconds' || item.unit === 'minutes';
      // best result per student
      const bestMap = {};
      (results || []).forEach(r => {
        const val = parseFloat(r.result_value);
        if (isNaN(val)) return;
        if (bestMap[r.student_id] === undefined) { bestMap[r.student_id] = val; }
        else { bestMap[r.student_id] = lowerIsBetter ? Math.min(bestMap[r.student_id], val) : Math.max(bestMap[r.student_id], val); }
      });
      // group by house
      const houseMap = {};
      Object.entries(bestMap).forEach(([sid, val]) => {
        const s = studentMap[sid];
        if (!s || !s.house) return;
        if (!houseMap[s.house]) houseMap[s.house] = [];
        houseMap[s.house].push({ student: s, val });
      });
      // sort each house
      Object.keys(houseMap).forEach(h => {
        houseMap[h].sort((a, b) => lowerIsBetter ? a.val - b.val : b.val - a.val);
      });
      setHouseRankings({ isOpen: true, item, data: houseMap, loading: false });
    } catch (e) {
      setHouseRankings(prev => ({ ...prev, loading: false, data: {} }));
    }
  };

  const confirmDeleteHistory = async () => {
    const item = modalConfig.payload;
    setModalConfig({ isOpen: false, type: null, payload: null });
    try {
      await supabase.from('trial_results').delete().eq('trial_id', selectedTrialId).eq('activity_name', item.name);
      setTrialHistory(prev => prev.filter(h => h.name !== item.name));
      showToast('Trial data deleted.');
    } catch (e) { showToast('Failed to delete trial data', 'error'); }
  };

  const saveHistoryName = async () => {
    if (!editingHistory.newName.trim()) return;
    try {
      const newName = editingHistory.newName.trim();
      const [{ error: e1 }, { error: e2 }] = await Promise.all([
        supabase.from('trial_results').update({ activity_name: newName }).eq('trial_id', selectedTrialId).eq('activity_name', editingHistory.oldName),
        supabase.from('trial_activity_sessions').update({ activity_name: newName }).eq('trial_id', selectedTrialId).eq('activity_name', editingHistory.oldName),
      ]);
      if (e1) throw e1;
      if (e2) throw e2;
      showToast('Trial name updated.');
      setEditingHistory(null);
      fetchHistory();
    } catch (e) { showToast('Failed to update trial name', 'error'); }
  };

  const saveHistoryUnit = async (item, newUnit) => {
    setEditingUnit(null);
    try {
      await Promise.all([
        supabase.from('trial_activity_sessions').update({ unit: newUnit }).eq('trial_id', selectedTrialId).eq('activity_name', item.name),
        supabase.from('trial_results').update({ unit: newUnit }).eq('trial_id', selectedTrialId).eq('activity_name', item.name),
      ]);
      setTrialHistory(prev => prev.map(h => h.name === item.name ? { ...h, unit: newUnit } : h));
      showToast('Unit updated.');
    } catch (e) { showToast('Failed to update unit', 'error'); }
  };

  return (
    <div className="space-y-6">
      <ConfirmModal isOpen={modalConfig.isOpen && modalConfig.type === 'delete-history'} title="Delete Trial Data" message={`Permanently delete all data recorded for "${modalConfig.payload?.name}" in this session?`} onConfirm={confirmDeleteHistory} onCancel={() => setModalConfig({ isOpen: false, type: null, payload: null })}/>

      {houseRankings.isOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{background:'rgba(0,0,0,0.5)'}} onClick={() => setHouseRankings(r => ({...r, isOpen: false}))}>
          <div className="bg-white dark:bg-slate-800 rounded-2xl shadow-2xl w-full max-w-2xl max-h-[85vh] flex flex-col" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-slate-700">
              <div className="flex items-center gap-2">
                <Trophy size={18} className="text-amber-500"/>
                <h2 className="font-bold text-slate-900 dark:text-white">{houseRankings.item?.name} — House Rankings</h2>
              </div>
              <button onClick={() => setHouseRankings(r => ({...r, isOpen: false}))} className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700"><X size={16}/></button>
            </div>
            <div className="overflow-y-auto flex-1 p-6">
              {houseRankings.loading ? (
                <div className="text-center py-10 text-slate-400">Loading rankings…</div>
              ) : !houseRankings.data || Object.keys(houseRankings.data).length === 0 ? (
                <div className="text-center py-10 text-slate-400">No results recorded yet.</div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  {Object.keys(houseRankings.data).sort().map(house => {
                    const athletes = houseRankings.data[house];
                    const lowerIsBetter = houseRankings.item?.unit === 'seconds' || houseRankings.item?.unit === 'minutes';
                    return (
                      <div key={house} className="border border-slate-200 dark:border-slate-700 rounded-xl overflow-hidden">
                        <div className="px-4 py-2.5 font-bold text-sm text-white" style={{background: houseColors?.[house] || '#64748b'}}>
                          {house}
                        </div>
                        <table className="w-full text-sm">
                          <tbody>
                            {athletes.slice(0, 8).map((a, i) => (
                              <tr key={a.student.id} className={i % 2 === 0 ? 'bg-white dark:bg-slate-800' : 'bg-slate-50 dark:bg-slate-700/50'}>
                                <td className="px-3 py-2 w-8">
                                  <span className={`inline-flex items-center justify-center w-6 h-6 rounded-full text-xs font-bold ${i === 0 ? 'bg-amber-400 text-white' : i === 1 ? 'bg-slate-300 text-slate-700' : i === 2 ? 'bg-amber-700 text-white' : i < 6 ? 'bg-sky-100 dark:bg-sky-900/40 text-sky-700 dark:text-sky-300' : 'bg-slate-100 dark:bg-slate-700 text-slate-500'}`}>
                                    {i + 1}
                                  </span>
                                </td>
                                <td className="px-3 py-2 font-medium text-slate-800 dark:text-white">{a.student.first_name} {a.student.last_name}</td>
                                <td className="px-3 py-2 text-right font-mono font-semibold text-slate-700 dark:text-slate-200">{a.val}{houseRankings.item?.unit || ''}</td>
                                {i === 5 && athletes.length > 6 && (
                                  <td/>
                                )}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="px-6 py-3 border-t border-slate-200 dark:border-slate-700 text-xs text-slate-400 text-center">
              {houseRankings.item?.unit === 'seconds' || houseRankings.item?.unit === 'minutes' ? 'Ranked fastest → slowest' : 'Ranked furthest/highest → shortest'}
              {' · Top 6 per house highlighted in blue = championship race qualifiers'}
            </div>
          </div>
        </div>
      )}
      <header className="mb-6 border-b border-slate-200 dark:border-slate-700 pb-4">
        <h1 className="text-2xl font-bold text-slate-900 dark:text-white">Hello, {user.first_name}</h1>
        <p className="text-slate-500 dark:text-slate-400">Select an activity below to start entering results.</p>
        {!trialsLocked && (
          <div className="flex bg-slate-200 dark:bg-slate-700 p-1 rounded-lg w-full sm:w-64 mt-4">
            <button onClick={() => setMode('events')} className={`flex-1 py-1.5 text-sm font-semibold rounded-md transition-colors ${mode === 'events' ? 'bg-white dark:bg-slate-600 text-blue-700 dark:text-blue-400 shadow-sm' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'}`}>Main Events</button>
            <button onClick={() => setMode('trials')} className={`flex-1 py-1.5 text-sm font-semibold rounded-md transition-colors ${mode === 'trials' ? 'bg-white dark:bg-slate-600 text-purple-700 dark:text-purple-400 shadow-sm' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'}`}>Trials / PE</button>
          </div>
        )}
      </header>

      {mode === 'events' && (
        <>
          <div className="bg-white/60 dark:bg-slate-800/60 backdrop-blur-md p-4 rounded-xl border border-white/80 dark:border-slate-700/60 flex flex-col sm:flex-row items-start sm:items-center gap-4 mb-6">
            <label className="font-semibold text-slate-700 dark:text-slate-300 whitespace-nowrap">Current Event:</label>
            <div className="relative w-full sm:max-w-md">
              <select value={selectedEventId} onChange={(e) => { setSelectedEventId(e.target.value); localStorage.setItem('sdp-staff-event', e.target.value); }} className="w-full px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-lg outline-none bg-white dark:bg-slate-700 dark:text-white font-medium shadow-sm appearance-none pr-8">
                {allEvents.length === 0 ? <option value="">No events available</option> : allEvents.map(evt => <option key={evt.id} value={evt.id}>{evt.name}{evt.is_active ? ' (Active)' : ''}</option>)}
              </select>
              <ChevronDown className="absolute right-2 top-2.5 text-slate-500 pointer-events-none" size={18}/>
            </div>
          </div>

          {!selectedEventId ? (
            <Card className="text-center py-12"><Trophy size={48} className="mx-auto text-slate-300 mb-4"/><p className="text-slate-500">No events found.</p></Card>
          ) : isLoading && assignedActivities.length === 0 ? (
            <Card className="text-center py-12"><Loader2 className="animate-spin mx-auto text-slate-400" size={28}/></Card>
          ) : assignedActivities.length === 0 ? (
            <Card className="text-center py-12 text-slate-500">No activities configured for this event.</Card>
          ) : (
            <>
              {/* Progress summary */}
              {(() => {
                const done = assignedActivities.filter(a => (resultCounts[a.id] || 0) > 0).length;
                const total = assignedActivities.length;
                return (
                  <div className="flex items-center gap-4 bg-white/60 dark:bg-slate-800/60 backdrop-blur-md border border-white/80 dark:border-slate-700/60 rounded-xl px-4 py-3 mb-2">
                    <div className="flex-1">
                      <div className="flex justify-between text-xs font-semibold text-slate-500 dark:text-slate-400 mb-1">
                        <span>Activities completed</span>
                        <span>{done}/{total}</span>
                      </div>
                      <div className="w-full bg-slate-200 dark:bg-slate-700 rounded-full h-1.5">
                        <div className="bg-emerald-500 h-1.5 rounded-full transition-all" style={{ width: `${total > 0 ? (done/total)*100 : 0}%` }}/>
                      </div>
                    </div>
                    {done === total && total > 0 && (
                      <span className="text-xs font-bold text-emerald-600 dark:text-emerald-400 flex items-center gap-1"><CheckCircle2 size={14}/> All done!</span>
                    )}
                  </div>
                );
              })()}
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {assignedActivities.map(activity => {
                  const record      = schoolRecords.find(r =>
                    normalizeString(r.activity_name) === normalizeString(activity.name.split(' ')[0].trim()) &&
                    normalizeString(r.age_group)     === normalizeString(activity.age_group) &&
                    normalizeString(r.gender)        === normalizeString(activity.gender)
                  );
                  const resultCount   = resultCounts[activity.id] || 0;
                  const isDone        = resultCount > 0;
                  const evtMeta       = allEvents.find(e => e.id === selectedEventId);
                  const eventLocked   = evtMeta?.is_locked ?? false;
                  const actLocked     = activity.is_locked ?? false;
                  const isLocked      = eventLocked || actLocked;

                  const handleLockActivity = async (e) => {
                    e.stopPropagation();
                    const next = !actLocked;
                    setAssignedActivities(prev => prev.map(a => a.id === activity.id ? { ...a, is_locked: next } : a));
                    await supabase.from('event_activities').update({ is_locked: next }).eq('id', activity.id);
                    showToast(next ? 'Activity locked' : 'Activity unlocked');
                  };

                  return (
                    <div key={activity.id}
                      onClick={() => !isLocked && onSelectActivity({ id: activity.id, name: activity.name, type: activity.activity_type, scoringType: activity.scoring_type || 'metric', ageGroup: activity.age_group, gender: activity.gender, participantsPerHouse: activity.participants_per_house || 2, isLocked, attemptsEnabled: activity.attempts_enabled ?? false, maxAttempts: activity.max_attempts ?? 3, tiebreakEnabled: activity.tiebreak_enabled ?? false, unit: activity.unit ?? 'm', higherIsBetter: activity.higher_is_better ?? true })}
                      className={`rounded-xl shadow-sm border p-5 transition-all duration-200 group relative overflow-hidden flex flex-col justify-between backdrop-blur-md
                        ${isLocked ? 'bg-white/40 dark:bg-slate-800/40 border-white/60 dark:border-slate-600/60 cursor-default opacity-75' :
                          isDone ? 'bg-emerald-50/70 dark:bg-emerald-900/20 border-emerald-200/60 dark:border-emerald-800/60 cursor-pointer hover:shadow-lg' :
                          'bg-white/60 dark:bg-slate-800/60 border-white/80 dark:border-slate-700/60 cursor-pointer hover:shadow-lg hover:border-sky-400/60'}`}>
                      <div className={`absolute top-0 left-0 w-1 h-full ${isLocked ? 'bg-slate-400' : isDone ? 'bg-emerald-500' : activity.activity_type === 'track' ? 'bg-sky-500' : activity.activity_type === 'field' ? 'bg-amber-500' : 'bg-purple-500'}`}/>
                      <div>
                        <div className="flex justify-between items-start mb-3 pl-2">
                          <span className="px-2 py-1 rounded text-xs font-bold uppercase tracking-wider bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300">{activity.activity_type.replace('_', ' ')}</span>
                          <div className="flex items-center gap-1.5">
                            {isDone && !isLocked && (
                              <span className="flex items-center gap-1 text-xs font-bold text-emerald-600 dark:text-emerald-400 bg-emerald-100 dark:bg-emerald-900/40 px-2 py-0.5 rounded-full">
                                <CheckCircle2 size={11}/> {resultCount} results
                              </span>
                            )}
                            {isLocked && (
                              <span className="flex items-center gap-1 text-xs font-bold text-slate-500 dark:text-slate-400 bg-slate-200 dark:bg-slate-700 px-2 py-0.5 rounded-full">
                                <Lock size={10}/> {eventLocked ? 'Event locked' : 'Locked'}
                              </span>
                            )}
                            <span className="text-xs font-bold bg-slate-800 dark:bg-slate-600 text-white px-2 py-1 rounded">{activity.age_group}</span>
                          </div>
                        </div>
                        <h3 className={`text-lg font-bold pl-2 transition-colors ${isLocked ? 'text-slate-500 dark:text-slate-400' : isDone ? 'text-emerald-800 dark:text-emerald-300' : 'text-slate-900 dark:text-white group-hover:text-sky-600'}`}>{activity.name}</h3>
                        <div className="flex items-center gap-1 mt-1 pl-2 text-slate-400 text-xs font-medium"><Users size={12}/> Top {activity.participants_per_house || 2} / House</div>
                      </div>
                      <div className="mt-3 pl-2 border-t border-slate-100 dark:border-slate-700 pt-3 flex items-center justify-between">
                        <span className={`text-sm font-semibold ${activity.gender === 'Boys' ? 'text-sky-600' : activity.gender === 'Girls' ? 'text-pink-600' : 'text-purple-600'}`}>{activity.gender}</span>
                        <div className="flex items-center gap-2">
                          {record && !isLocked && <div className="flex items-center gap-1 text-[10px] font-bold text-amber-600 bg-amber-50 dark:bg-amber-900/30 px-1.5 py-0.5 rounded truncate max-w-[100px]"><Medal size={10} className="shrink-0"/> {record.record_value}{activity.activity_type==='track'?'s':'m'}</div>}
                          {!eventLocked && (
                            <button onClick={handleLockActivity}
                              className={`p-1.5 rounded-lg transition-colors ${actLocked ? 'text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/30 hover:bg-amber-100' : 'text-slate-300 hover:text-slate-500 dark:hover:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700'}`}
                              title={actLocked ? 'Unlock activity' : 'Lock activity'}>
                              {actLocked ? <Lock size={14}/> : <Unlock size={14}/>}
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </>
      )}

      {mode === 'trials' && (
        <div className="space-y-5">
          {/* Session bucket selector */}
          {allTrials.length === 0 ? (
            <Card className="text-center py-10 text-slate-500">
              <ClipboardList size={36} className="mx-auto mb-3 text-slate-300"/>
              <p className="font-semibold">No trial sessions yet</p>
              <p className="text-sm mt-1">Ask your organiser to create a Trial Session bucket first.</p>
            </Card>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-3">
                <label className="font-semibold text-slate-700 dark:text-slate-300 whitespace-nowrap text-sm">Session:</label>
                <div className="relative flex-1 min-w-[180px] max-w-sm">
                  <select value={selectedTrialId} onChange={(e) => setSelectedTrialId(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-xl outline-none bg-white dark:bg-slate-700 dark:text-white font-medium shadow-sm appearance-none pr-8 text-sm">
                    {allTrials.map(t => <option key={t.id} value={t.id}>{t.name} ({t.trial_date})</option>)}
                  </select>
                  <ChevronDown className="absolute right-2 top-2.5 text-slate-500 pointer-events-none" size={16}/>
                </div>
                {allEvents.length > 0 && (
                  <>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 whitespace-nowrap text-sm">Event:</label>
                    <div className="relative flex-1 min-w-[180px] max-w-sm">
                      <select value={selectedEventId} onChange={(e) => { setSelectedEventId(e.target.value); setTrialFilters(f => ({ ...f, eventActivityId: null, customActivityName: '' })); }}
                        className="w-full px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-xl outline-none bg-white dark:bg-slate-700 dark:text-white font-medium shadow-sm appearance-none pr-8 text-sm">
                        {allEvents.map(ev => <option key={ev.id} value={ev.id}>{ev.name}</option>)}
                      </select>
                      <ChevronDown className="absolute right-2 top-2.5 text-slate-500 pointer-events-none" size={16}/>
                    </div>
                  </>
                )}
              </div>

              {/* Start a new activity */}
              <Card>
                <h3 className="font-bold text-slate-800 dark:text-white mb-4 flex items-center gap-2"><Plus size={16} className="text-purple-500"/> New Entry Session</h3>

                {/* Row 1: Link to event activity (or free-form fallback) */}
                <div className="mb-3">
                  <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">Link to Event Activity <span className="text-red-400">*</span></label>
                  {trialEventActivities.length > 0 ? (
                    <div className="relative">
                      <select
                        value={trialFilters.eventActivityId || ''}
                        onChange={(e) => {
                          const ea = trialEventActivities.find(a => a.id === e.target.value);
                          if (ea) {
                            setTrialFilters(f => ({
                              ...f,
                              eventActivityId: ea.id,
                              customActivityName: ea.name,
                              ageGroup: ea.age_group || f.ageGroup,
                              gender: ea.gender || f.gender,
                              unit: ea.unit || f.unit,
                            }));
                          } else {
                            setTrialFilters(f => ({ ...f, eventActivityId: null, customActivityName: '' }));
                          }
                        }}
                        className="w-full px-3 py-2.5 border border-slate-300 dark:border-slate-600 rounded-xl outline-none bg-white dark:bg-slate-700 dark:text-white text-sm appearance-none pr-8">
                        <option value="">— Select event activity —</option>
                        {(() => {
                          const linked = sortedTrialEventActivities.filter(ea => linkedEaIds.has(ea.id));
                          const avail  = sortedTrialEventActivities.filter(ea => !linkedEaIds.has(ea.id));
                          return (
                            <>
                              {linked.length > 0 && (
                                <optgroup label={`✓ Already linked (${linked.length})`}>
                                  {linked.map(ea => <option key={ea.id} value={ea.id}>✓ {ea.age_group} {ea.gender} — {ea.name}</option>)}
                                </optgroup>
                              )}
                              {avail.length > 0 && (
                                <optgroup label={`Available (${avail.length})`}>
                                  {avail.map(ea => <option key={ea.id} value={ea.id}>{ea.age_group} {ea.gender} — {ea.name}</option>)}
                                </optgroup>
                              )}
                            </>
                          );
                        })()}
                      </select>
                      <ChevronDown className="absolute right-2 top-3 text-slate-500 pointer-events-none" size={16}/>
                    </div>
                  ) : (
                    <input type="text" placeholder="e.g. 100m Sprint, High Jump, Discus…"
                      value={trialFilters.customActivityName} onChange={(e) => setTrialFilters({...trialFilters, customActivityName: e.target.value})}
                      className="w-full px-3 py-2.5 border border-slate-300 dark:border-slate-600 rounded-xl outline-none focus:ring-2 focus:ring-purple-400 bg-white dark:bg-slate-700 dark:text-white text-sm"/>
                  )}
                  {trialFilters.eventActivityId && (
                    <p className="text-xs text-emerald-600 dark:text-emerald-400 mt-1 font-medium">✓ Linked — results will be matched to the {trialFilters.customActivityName} event activity</p>
                  )}
                </div>

                {/* Row 1b: Unit + Scoring mode */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">Unit of Measurement</label>
                    <select value={trialFilters.unit} onChange={(e) => setTrialFilters({...trialFilters, unit: e.target.value})}
                      className="w-full px-3 py-2.5 border border-slate-300 dark:border-slate-600 rounded-xl outline-none bg-white dark:bg-slate-700 dark:text-white text-sm">
                      <option value="seconds">Time — seconds (sprints)</option>
                      <option value="minutes">Time — minutes (middle distance)</option>
                      <option value="m">Distance/Height — m (jumps, throws)</option>
                      <option value="cm">Distance/Height — cm</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">Scoring Mode</label>
                    <select value={trialFilters.scoringMode} onChange={(e) => setTrialFilters({...trialFilters, scoringMode: e.target.value, numAttempts: 3, heights: []})}
                      className="w-full px-3 py-2.5 border border-slate-300 dark:border-slate-600 rounded-xl outline-none bg-white dark:bg-slate-700 dark:text-white text-sm">
                      <option value="standard">Standard (single result)</option>
                      <option value="best_of_n">Best of N attempts</option>
                      <option value="heights">Heights / Tiers</option>
                    </select>
                  </div>
                  {trialFilters.scoringMode === 'best_of_n' && (
                    <div>
                      <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">Number of Attempts</label>
                      <input type="number" min="2" max="6" value={trialFilters.numAttempts}
                        onChange={(e) => setTrialFilters({...trialFilters, numAttempts: Math.max(2, Math.min(6, parseInt(e.target.value)||3))})}
                        className="w-full px-3 py-2.5 border border-slate-300 dark:border-slate-600 rounded-xl outline-none bg-white dark:bg-slate-700 dark:text-white text-sm text-center"/>
                    </div>
                  )}
                  {trialFilters.scoringMode === 'heights' && (
                    <div className="sm:col-span-2">
                      <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">Heights (m) — add in order</label>
                      <div className="flex flex-wrap gap-1.5 mb-1.5">
                        {trialFilters.heights.map((h, i) => (
                          <span key={i} className="inline-flex items-center gap-1 bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-300 px-2 py-0.5 rounded-full text-xs font-mono">
                            {h}m
                            <button onClick={() => setTrialFilters(f => ({...f, heights: f.heights.filter((_, j) => j !== i)}))} className="text-purple-400 hover:text-red-500 ml-0.5">×</button>
                          </span>
                        ))}
                        {trialFilters.heights.length === 0 && <span className="text-xs text-slate-400 italic">No heights added yet</span>}
                      </div>
                      <div className="flex gap-2">
                        <input type="number" step="0.01" placeholder="e.g. 1.00" value={newHeightInput} onChange={e => setNewHeightInput(e.target.value)}
                          onKeyDown={e => { if (e.key === 'Enter') { const v = parseFloat(newHeightInput); if (!isNaN(v) && v > 0 && !trialFilters.heights.includes(v)) { setTrialFilters(f => ({...f, heights: [...f.heights, v].sort((a,b)=>a-b)})); setNewHeightInput(''); } } }}
                          className="flex-1 px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-lg outline-none text-sm bg-white dark:bg-slate-700 dark:text-white [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"/>
                        <button onClick={() => { const v = parseFloat(newHeightInput); if (!isNaN(v) && v > 0 && !trialFilters.heights.includes(v)) { setTrialFilters(f => ({...f, heights: [...f.heights, v].sort((a,b)=>a-b)})); setNewHeightInput(''); } }}
                          className="px-3 py-2 bg-purple-500 text-white rounded-lg text-sm hover:bg-purple-600 transition-colors">Add</button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Row 2: Who are we scoring — always visible */}
                <p className="text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2">Filter roster to</p>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4 p-3 bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-100 dark:border-slate-700">
                  <div>
                    <label className="block text-xs font-semibold text-slate-500 mb-1">Age Group</label>
                    <select value={trialFilters.ageGroup} onChange={(e) => setTrialFilters({...trialFilters, ageGroup: e.target.value})}
                      className="w-full px-2 py-2 border border-slate-300 dark:border-slate-600 rounded-lg outline-none bg-white dark:bg-slate-700 dark:text-white text-sm">
                      <option value="All">All ages</option>
                      {['U10','U11','U12','U13','U14','U15','U16','U17','U18','U19','Open'].map(a => <option key={a} value={a}>{a}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-500 mb-1">Gender</label>
                    <select value={trialFilters.gender} onChange={(e) => setTrialFilters({...trialFilters, gender: e.target.value})}
                      className="w-full px-2 py-2 border border-slate-300 dark:border-slate-600 rounded-lg outline-none bg-white dark:bg-slate-700 dark:text-white text-sm">
                      <option value="All">All</option>
                      <option value="Boys">Boys</option>
                      <option value="Girls">Girls</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-500 mb-1">House</label>
                    <select value={trialFilters.house} onChange={(e) => setTrialFilters({...trialFilters, house: e.target.value})}
                      className="w-full px-2 py-2 border border-slate-300 dark:border-slate-600 rounded-lg outline-none bg-white dark:bg-slate-700 dark:text-white text-sm">
                      <option value="All">All houses</option>
                      {Object.keys(houseColors).sort().map(h => <option key={h} value={h}>{h}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-500 mb-1">Class <span className="text-slate-400 font-normal">(optional)</span></label>
                    <input type="text" placeholder="8A, 8B…" value={trialFilters.className} onChange={(e) => setTrialFilters({...trialFilters, className: e.target.value})}
                      className="w-full px-2 py-2 border border-slate-300 dark:border-slate-600 rounded-lg outline-none focus:ring-2 focus:ring-purple-400 bg-white dark:bg-slate-700 dark:text-white text-sm"/>
                  </div>
                </div>

                <Button onClick={handleStartTrial} variant="primary" className="w-full sm:w-auto" disabled={!trialFilters.customActivityName.trim()}>
                  <Activity size={16}/> Load Roster &amp; Start Scoring
                </Button>
              </Card>

              {/* Recent activities from this session */}
              {trialHistory.length > 0 && (
                <Card className="!p-0 overflow-hidden">
                  <div className="px-5 py-3 border-b border-slate-100 dark:border-slate-700">
                    <div className="flex items-center justify-between">
                      <h3 className="font-bold text-slate-800 dark:text-white text-sm flex items-center gap-2"><Clock size={15} className="text-purple-500"/> Saved Trials</h3>
                      <span className="text-xs text-slate-400">{trialHistory.length} recorded</span>
                    </div>
                    <p className="text-xs text-slate-400 mt-0.5">Click a trial to reload the same roster with saved results.</p>
                  </div>
                  <div className="divide-y divide-slate-100 dark:divide-slate-700">
                    {trialHistory.map((item, idx) => (
                      <div key={idx} className={`flex items-center gap-3 px-5 py-3 transition-colors group ${item.isComplete ? 'bg-emerald-50 dark:bg-emerald-900/20 hover:bg-emerald-100 dark:hover:bg-emerald-900/30' : 'hover:bg-purple-50 dark:hover:bg-purple-900/20'}`}>
                        {editingHistory && editingHistory.oldName === item.name ? (
                          <div className="flex items-center gap-2 flex-1" onClick={e => e.stopPropagation()}>
                            <input autoFocus type="text" value={editingHistory.newName} onChange={(e) => setEditingHistory({...editingHistory, newName: e.target.value})}
                              className="flex-1 px-2 py-1 text-sm border border-purple-300 rounded-lg outline-none dark:bg-slate-700 dark:text-white"/>
                            <button onClick={saveHistoryName} className="p-1 text-emerald-600 hover:bg-emerald-50 rounded"><CheckCircle2 size={16}/></button>
                            <button onClick={() => setEditingHistory(null)} className="p-1 text-slate-400 hover:bg-slate-100 rounded"><X size={16}/></button>
                          </div>
                        ) : (
                          <>
                            <button onClick={() => openHistorySession(item)} className="flex-1 flex items-center gap-3 text-left min-w-0">
                              <div className={`p-2 rounded-lg shrink-0 ${item.isComplete ? 'bg-emerald-100 dark:bg-emerald-900/40' : 'bg-purple-100 dark:bg-purple-900/40'}`}>
                                <Activity size={14} className={item.isComplete ? 'text-emerald-600 dark:text-emerald-400' : 'text-purple-600 dark:text-purple-400'}/>
                              </div>
                              <div className="min-w-0">
                                <p className={`font-semibold text-sm truncate ${item.isComplete ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-800 dark:text-white group-hover:text-purple-700'}`}>{item.name}</p>
                                <p className="text-xs text-slate-400 flex items-center gap-1.5 flex-wrap">
                                  {editingUnit === item.name ? (
                                    <select autoFocus value={item.unit}
                                      onChange={e => saveHistoryUnit(item, e.target.value)}
                                      onBlur={() => setEditingUnit(null)}
                                      onClick={e => e.stopPropagation()}
                                      className="text-xs px-1.5 py-0.5 border border-purple-300 rounded bg-white dark:bg-slate-700 dark:text-white outline-none">
                                      <option value="seconds">seconds</option>
                                      <option value="minutes">minutes</option>
                                      <option value="m">m</option>
                                      <option value="cm">cm</option>
                                    </select>
                                  ) : (
                                    <button onClick={e => { e.stopPropagation(); e.preventDefault(); setEditingUnit(item.name); }}
                                      className="underline decoration-dotted hover:text-purple-500 cursor-pointer"
                                      title="Click to change unit">{item.unit}</button>
                                  )}
                                  · <span className={`font-semibold ${item.isComplete ? 'text-emerald-500' : 'text-purple-500'}`}>{item.count} student{item.count !== 1 ? 's' : ''}</span>
                                  {item.savedFilters?.eventActivityId
                                    ? <span className="text-emerald-500 font-medium">· ✓ linked</span>
                                    : <span className="text-amber-500 font-medium">· unlinked</span>
                                  }
                                </p>
                              </div>
                            </button>
                            {/* Link picker inline */}
                            {linkingItem === item.name ? (
                              <div className="flex items-center gap-1.5 shrink-0" onClick={e => e.stopPropagation()}>
                                <div className="relative">
                                  <select autoFocus defaultValue=""
                                    onChange={e => { if (e.target.value) saveLinkHistorySession(item, e.target.value); }}
                                    className="text-xs px-2 py-1.5 border border-purple-300 dark:border-purple-600 rounded-lg bg-white dark:bg-slate-700 dark:text-white outline-none max-w-[180px]">
                                    <option value="" disabled>Pick event activity…</option>
                                    {(() => {
                                      const linked = sortedTrialEventActivities.filter(ea => linkedEaIds.has(ea.id));
                                      const avail  = sortedTrialEventActivities.filter(ea => !linkedEaIds.has(ea.id));
                                      return (
                                        <>
                                          {linked.length > 0 && (
                                            <optgroup label={`✓ Already linked (${linked.length})`}>
                                              {linked.map(ea => <option key={ea.id} value={ea.id}>✓ {ea.age_group} {ea.gender} — {ea.name}</option>)}
                                            </optgroup>
                                          )}
                                          {avail.length > 0 && (
                                            <optgroup label={`Available (${avail.length})`}>
                                              {avail.map(ea => <option key={ea.id} value={ea.id}>{ea.age_group} {ea.gender} — {ea.name}</option>)}
                                            </optgroup>
                                          )}
                                        </>
                                      );
                                    })()}
                                  </select>
                                </div>
                                <button onClick={() => setLinkingItem(null)} className="p-1 text-slate-400 hover:text-slate-600 rounded"><X size={14}/></button>
                              </div>
                            ) : (
                              <div className="flex gap-1 items-center shrink-0">
                                <button onClick={e => { e.stopPropagation(); fetchHouseRankings(item); }}
                                  className="p-1.5 rounded transition-colors text-amber-400 hover:text-amber-600 hover:bg-amber-50 dark:hover:bg-amber-900/30"
                                  title="House Rankings">
                                  <Trophy size={14}/>
                                </button>
                                <button onClick={e => { e.stopPropagation(); toggleHistoryComplete(item); }}
                                  className={`p-1.5 rounded transition-colors ${item.isComplete ? 'text-emerald-500 bg-emerald-100 dark:bg-emerald-900/40' : 'text-slate-300 hover:text-emerald-500 hover:bg-emerald-50 dark:hover:bg-emerald-900/30'}`}
                                  title={item.isComplete ? 'Mark incomplete' : 'Mark complete'}>
                                  <CheckCircle2 size={16}/>
                                </button>
                                <button onClick={e => { e.stopPropagation(); setLinkingItem(item.name); }}
                                  className={`p-1.5 rounded transition-colors text-xs font-semibold ${item.savedFilters?.eventActivityId ? 'text-emerald-500 hover:bg-emerald-50 dark:hover:bg-emerald-900/30' : 'text-amber-500 hover:bg-amber-50 dark:hover:bg-amber-900/30'}`}
                                  title={item.savedFilters?.eventActivityId ? 'Re-link to event activity' : 'Link to event activity'}>
                                  <Link size={14}/>
                                </button>
                                <div className="flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                                  <button onClick={e => { e.stopPropagation(); setEditingHistory({ oldName: item.name, newName: item.name }); }}
                                    className="p-1.5 text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/30 rounded" title="Rename"><Edit size={13}/></button>
                                  <button onClick={e => { e.stopPropagation(); setModalConfig({ isOpen: true, type: 'delete-history', payload: item }); }}
                                    className="p-1.5 text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30 rounded" title="Delete"><Trash2 size={13}/></button>
                                </div>
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    ))}
                  </div>
                </Card>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
};

// --- STAFF DASHBOARD: SCORING VIEW ---
const StaffScoringView = ({ user, showToast, activity, houseColors, schoolRecords, onClose, refreshRecords }) => {
  const isTrial = activity.isTrial;
  const isLocked = !isTrial && (activity.isLocked ?? false);

  const [studentRoster, setStudentRoster]   = useState([]);
  const [scores, setScores]                 = useState({});
  const [isLoading, setIsLoading]           = useState(true);
  const [isRefreshingRoster, setIsRefreshingRoster] = useState(false);
  const [isSaving, setIsSaving]             = useState(false);
  const [sortConfig, setSortConfig]         = useState(isTrial
    ? { key: 'last_name', direction: 'asc', secondaryKey: null }
    : { key: 'house', direction: 'asc', secondaryKey: 'last_name' });
  const [modalConfig, setModalConfig]       = useState({ isOpen: false, type: null, payload: null });
  const [eventAbsentees, setEventAbsentees] = useState([]);
  // Times that were generated from a position change rather than typed (never set records)
  const [adjustedIds, setAdjustedIds]       = useState(new Set());
  // High jump on sports day: { studentId: { '1.00': 'xo', ... } } and the bar heights in use
  const isHighJumpEvent = !isTrial && /high\s*jump/i.test(activity.name || '');
  const [hjMarks, setHjMarks]               = useState({});
  const [hjHeights, setHjHeights]           = useState([]);
  const [hjActive, setHjActive]             = useState(null);
  const [hjStartInput, setHjStartInput]     = useState('');
  const [hjUnsaved, setHjUnsaved]           = useState(new Set());
  const [hjEditing, setHjEditing]           = useState(null); // athlete whose marks are open for correction
  // Sprints on sports day open in the heats printed on the Athletes List
  const [heatSize, setHeatSize]             = useState(!isTrial && activity.type === 'track' ? 'planned' : 'All');
  const [manualHeats, setManualHeats]       = useState({});
  const [activeHeat, setActiveHeat]         = useState(1);
  const [savedHeats, setSavedHeats]         = useState(new Set());
  const [currentRecord, setCurrentRecord]   = useState(null);
  const [isEditingRecord, setIsEditingRecord] = useState(false);
  const [editableRecord, setEditableRecord] = useState({ value: '', holder: '' });
  const [kickedNamesCache, setKickedNamesCache] = useState({});
  const [timerSeconds, setTimerSeconds]     = useState(0);
  const [timerRunning, setTimerRunning]     = useState(false);
  const [timerPreset, setTimerPreset]       = useState(120);
  const [showFlagModal, setShowFlagModal]   = useState(false);
  const [flagType, setFlagType]             = useState('issue');
  const [flagMessage, setFlagMessage]       = useState('');
  const [showUnsavedWarning, setShowUnsavedWarning] = useState(false);
  const [isDirty, setIsDirty] = useState(false);
  const [pendingHeat, setPendingHeat] = useState(null);
  const [showUnsavedHeatModal, setShowUnsavedHeatModal] = useState(false);
  const [lastSavedTime, setLastSavedTime] = useState(null);
  // Results as saved in the database, for the Points column (what Live Standings will count)
  const [savedResults, setSavedResults] = useState([]);
  useEffect(() => {
    if (isTrial || !lastSavedTime) return;
    let cancelled = false;
    supabase.from('event_results').select('*').eq('event_activity_id', activity.id)
      .then(({ data }) => { if (!cancelled && data) setSavedResults(data); });
    return () => { cancelled = true; };
  }, [lastSavedTime, activity.id, isTrial]);
  const [savedStudentIds, setSavedStudentIds] = useState(new Set());
  // Results this device has loaded or saved. Only these can be deleted by emptying a box, so a save never
  // deletes a result that another phone entered for the same event after this one opened it.
  const knownIds = React.useRef(new Set());
  const [saveError, setSaveError] = useState(null); // persistent save-failure message

  // Per-student position override for track activities where a time isn't available
  const [positionOverrides, setPositionOverrides] = useState({});
  // Heats set to full position mode (no times for anyone in that heat)
  const [positionHeats, setPositionHeats] = useState(new Set());

  const togglePositionMode = (studentId) => {
    setPositionOverrides(prev => {
      const next = { ...prev };
      if (next[studentId] !== undefined) { delete next[studentId]; }
      else { next[studentId] = null; }
      return next;
    });
    setScores(prev => { const next = { ...prev }; delete next[studentId]; return next; });
    setIsDirty(true);
  };

  const toggleHeatPositionMode = (heatNum) => {
    const studentsInHeat = (groupedRoster[heatNum] || []);
    setPositionHeats(prev => {
      const next = new Set(prev);
      if (next.has(heatNum)) {
        next.delete(heatNum);
        // Clear position overrides for students in this heat
        setPositionOverrides(po => {
          const updated = { ...po };
          studentsInHeat.forEach(s => { delete updated[s.id]; });
          return updated;
        });
      } else {
        next.add(heatNum);
        // Set all students in this heat to position mode (no position selected yet)
        setPositionOverrides(po => {
          const updated = { ...po };
          studentsInHeat.forEach(s => { if (updated[s.id] === undefined) updated[s.id] = null; });
          return updated;
        });
        setScores(prev => {
          const next = { ...prev };
          studentsInHeat.forEach(s => { delete next[s.id]; });
          return next;
        });
      }
      return next;
    });
    setIsDirty(true);
  };

  // Trial-specific scoring mode state
  const tScoringMode  = isTrial ? (activity.filters?.scoringMode  || 'standard') : 'standard';
  const tNumAttempts  = isTrial ? (activity.filters?.numAttempts  || 3)           : 3;
  const tHeights      = isTrial ? (activity.filters?.heights      || [])          : [];
  const [trialAttempts, setTrialAttempts]   = useState({}); // { sid: { 1: val, 2: val, ... } }
  const [heightResults, setHeightResults]   = useState({}); // { sid: { '1.00': 'o'|'x'|'-' } }
  const [jumpOffScores, setJumpOffScores]   = useState({}); // { sid: value } for heights jump-off

  // localStorage backup key for trial sessions
  const trialBackupKey = isTrial
    ? `sdp-trial-backup-${activity.trialData?.id}-${activity.filters?.customActivityName}`
    : null;

  // Write trial state to localStorage whenever it changes (safety net against refresh)
  useEffect(() => {
    if (!isTrial || !trialBackupKey) return;
    try {
      localStorage.setItem(trialBackupKey, JSON.stringify({
        scores, trialAttempts, heightResults, jumpOffScores, savedAt: Date.now(),
      }));
    } catch (e) {}
  }, [scores, trialAttempts, heightResults, jumpOffScores, isTrial, trialBackupKey]);

  // Warn before browser close/refresh if there are unsaved changes
  useEffect(() => {
    const handler = (e) => {
      if (!isDirty && !saveError) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [isDirty, saveError]);

  // Multi-attempt state (only used when activity.attemptsEnabled)
  const [attempts, setAttempts]             = useState({});
  // Field attempts: text being typed in an attempt cell, and cells whose save failed
  const [attDrafts, setAttDrafts]           = useState({});
  const [attFailed, setAttFailed]           = useState(new Set());

  useEffect(() => {
    if (isTrial) { setCurrentRecord(null); return; }
    const matched = schoolRecords.find(r =>
      normalizeString(r.activity_name) === normalizeString((activity.name || '').trim()) &&
      normalizeString(r.age_group)     === normalizeString(activity.ageGroup) &&
      normalizeString(r.gender)        === normalizeString(activity.gender)
    );
    setCurrentRecord(matched || null);
  }, [schoolRecords, activity, isTrial]);
  // Mirrors currentRecord so several record checks within one save see each other's changes immediately
  const recordRef = React.useRef(null);
  useEffect(() => { recordRef.current = currentRecord; }, [currentRecord]);

  const fetchRoster = useCallback(async (isRefresh = false) => {
    if (isRefresh) setIsRefreshingRoster(true); else setIsLoading(true);
    try {
      if (isTrial) {
        let query = supabase.from('students').select('*').eq('school_id', user.school_id);
        if (activity.filters.ageGroup !== 'All') query = query.eq('age_group', (activity.filters.ageGroup||'').replace(' (Open)','').trim());
        if (activity.filters.house   !== 'All') query = query.eq('house', activity.filters.house.trim());
        if (activity.filters.gender  !== 'All') query = query.eq('gender', activity.filters.gender);
        const { data: students } = await query;
        let filtered = students || [];
        if (activity.filters.className.trim() !== '') {
          const classList = activity.filters.className.split(',').map(c => c.trim().toLowerCase()).filter(Boolean);
          // startsWith: "6" matches "6.1","6.2","6A" but not "16"; "6.2" matches only "6.2"
          if (classList.length > 0) filtered = filtered.filter(s => classList.some(c => (s.class||'').toLowerCase().startsWith(c)));
        }
        if (activity.isHistory) {
          // History mode: show the full filtered roster (same as a fresh session)
          // but pre-fill scores from saved results. Any scored student not in the
          // current filter is appended as an extra so nothing already saved is lost.
          const { data: existing } = await supabase.from('trial_results').select('*, students(*)').eq('trial_id', activity.trialData.id).eq('activity_name', activity.filters.customActivityName);
          if (existing && existing.length > 0) {
            const loaded = {};
            const extras = [];
            const attLoaded = {};
            const htLoaded = {};
            const jumpOffLoaded = {};
            existing.forEach(tr => {
              const sd = Array.isArray(tr.students) ? tr.students[0] : (tr.students || null);
              if (sd) {
                loaded[sd.id] = tr.result_value;
                if (tr.attempts_json) {
                  if (tScoringMode === 'best_of_n') attLoaded[sd.id] = tr.attempts_json;
                  else if (tScoringMode === 'heights') {
                    htLoaded[sd.id] = tr.attempts_json.heights || tr.attempts_json;
                    if (tr.attempts_json.jumpOff) jumpOffLoaded[sd.id] = String(tr.attempts_json.jumpOff);
                  }
                }
                if (!filtered.some(s => s.id === sd.id)) extras.push(sd);
              }
            });
            setStudentRoster([...filtered, ...extras]);
            if (!isRefresh) {
              setScores(loaded);
              setTrialAttempts(attLoaded);
              setHeightResults(htLoaded);
              setJumpOffScores(jumpOffLoaded);
            }
          } else setStudentRoster(filtered);
        } else setStudentRoster(filtered);

        // Restore unsaved trial data from localStorage backup (protects against accidental refresh)
        if (!isRefresh) {
          try {
            const raw = localStorage.getItem(trialBackupKey);
            if (raw) {
              const backup = JSON.parse(raw);
              const hasUnsaved = Object.keys(backup.scores || {}).some(k => backup.scores[k] != null && backup.scores[k] !== '')
                || Object.keys(backup.trialAttempts || {}).length > 0
                || Object.keys(backup.heightResults || {}).length > 0;
              if (hasUnsaved) {
                setScores(prev => ({ ...prev, ...backup.scores }));
                if (backup.trialAttempts) setTrialAttempts(backup.trialAttempts);
                if (backup.heightResults) setHeightResults(backup.heightResults);
                if (backup.jumpOffScores) setJumpOffScores(backup.jumpOffScores);
                setIsDirty(true);
                showToast('Restored unsaved trial data from local backup', 'warning');
              }
            }
          } catch (e) {}
        }

      } else {
        const { data: absentees } = await supabase.from('event_absences').select('student_id, absence_status').eq('event_activity_id', activity.id);
        const absentList = (absentees || []).map(a => ({ id: a.student_id, status: a.absence_status || 'DNS' }));
        setEventAbsentees(absentList);
        const absentIds = absentList.map(a => a.id);

        // Same selection as the printed Athletes List. Sprints: everyone in their printed heat (an absent
        // runner just drops out, heats don't shift). Other events: the selected athletes, with absentees
        // removed before ranking so the house reserve moves up into their place.
        const sel = await loadSelectionData(user.school_id, '*');
        const selEa = sel.eventActivities.find(e => e.id === activity.id);
        const absentSet = new Set(absentIds);
        const isTrackAct = isTrackEaOf(selEa);
        const pool = isTrackAct ? sel.students : sel.students.filter(s => !absentSet.has(s.id));
        const entries = selEa ? (computeSelections(sel.eventActivities, pool, sel.results, [selEa])[selEa.id] || []) : [];
        const finalRoster = entries
          .filter(e => (isTrackAct ? e.heat != null : e.selected) && !absentSet.has(e.student_id))
          .map(e => ({ ...e.student, best_trial_score: parseFloat(e.result_value), selection_heat: isTrackAct ? e.heat : null }));
        setStudentRoster(finalRoster);

        const { data: existing } = await supabase.from('event_results').select('*').eq('event_activity_id', activity.id);
        setAdjustedIds(new Set((existing || []).filter(r => r.is_adjusted).map(r => r.student_id)));
        setSavedResults(existing || []);
        (existing || []).forEach(r => knownIds.current.add(r.student_id));
        if (isHighJumpEvent && !isRefresh) {
          const marks = {};
          const heights = new Set();
          (existing || []).forEach(r => {
            const h = r.attempts_json?.heights;
            if (!h) return;
            marks[r.student_id] = h;
            Object.keys(h).forEach(k => heights.add(k));
          });
          const sorted = [...heights].sort((a, b) => parseFloat(a) - parseFloat(b));
          setHjMarks(marks);
          setHjHeights(sorted);
          setHjActive(sorted[sorted.length - 1] || null);
        }
        if (existing && existing.length > 0) {
          const loaded = {};
          // Sprints: a saved position-only result (9000 + place) reopens as a position, not as a "time" of 9001
          const posLoaded = {};
          const sprintPositions = activity.type === 'track' && activity.scoringType !== 'placing' && !isRelayAct({ activity_type: activity.type, name: activity.name });
          existing.forEach(r => {
            const v = parseFloat(r.result_value);
            if (sprintPositions && v >= 9000) posLoaded[r.student_id] = Math.round(v - 9000);
            else loaded[r.student_id] = r.result_value;
          });
          if (!isRefresh) setPositionOverrides(posLoaded);
          if (!isRefresh) {
            // Check for a localStorage backup with unsaved scores (backup overrides DB for unsaved entries)
            try {
              const raw = localStorage.getItem(`sdp-score-backup-${activity.id}`);
              if (raw) {
                const { scores: backup } = JSON.parse(raw);
                const hasUnsaved = Object.keys(backup).some(k => backup[k] && String(backup[k]).trim() !== '' && !loaded[k]);
                if (hasUnsaved) {
                  setScores({ ...loaded, ...backup });
                  setIsDirty(true);
                  showToast('Restored unsaved scores from local backup', 'warning');
                } else { setScores(loaded); }
              } else { setScores(loaded); }
            } catch (e) { setScores(loaded); }
          } else setScores(prev => ({ ...loaded, ...prev }));
        } else if (!isRefresh) {
          // No DB scores yet — still check for a backup from a previous session
          try {
            const raw = localStorage.getItem(`sdp-score-backup-${activity.id}`);
            if (raw) {
              const { scores: backup } = JSON.parse(raw);
              if (Object.keys(backup).some(k => backup[k] && String(backup[k]).trim() !== '')) {
                setScores(backup);
                setIsDirty(true);
                showToast('Restored unsaved scores from local backup', 'warning');
              }
            }
          } catch (e) {}
        }
        if (activity.attemptsEnabled) {
          const { data: attData } = await supabase.from('activity_attempts').select('*').eq('activity_id', activity.id);
          if (attData && attData.length > 0) {
            const attMap = {};
            attData.forEach(a => {
              const key = a.attempt_type === 'tiebreak' ? `tb_${a.tiebreak_round}_${a.student_id}` : `${a.attempt_number}_${a.student_id}`;
              attMap[key] = { value: a.value, isFoul: a.is_foul, attemptNumber: a.attempt_number, attemptType: a.attempt_type, tiebreakRound: a.tiebreak_round };
            });
            if (!isRefresh) setAttempts(attMap);
          }
        }
      }
    } catch (e) { console.error('Roster Fetch Error:', e); showToast('Failed to load roster.', 'error'); }
    finally { if (isRefresh) setIsRefreshingRoster(false); else setIsLoading(false); }
  }, [activity, user, isTrial]);

  useEffect(() => { fetchRoster(); }, [fetchRoster]);

  useEffect(() => {
    if (isTrial || eventAbsentees.length === 0) return;
    const unknown = eventAbsentees.filter(a => !kickedNamesCache[a.id]).map(a => a.id);
    if (unknown.length === 0) return;
    supabase.from('students').select('id, first_name, last_name').in('id', unknown).then(({ data }) => {
      if (data) {
        setKickedNamesCache(prev => {
          const next = { ...prev };
          data.forEach(s => { next[s.id] = s; });
          return next;
        });
      }
    });
  }, [eventAbsentees, activity, kickedNamesCache]);

  // Reset to heat 1 whenever heat size changes
  useEffect(() => { setActiveHeat(1); setSavedHeats(new Set()); setIsDirty(false); }, [heatSize]);

  const changeHeatSize = (newSize) => {
    if (isDirty && !window.confirm('You have unsaved scores. Changing heat size will clear them. Continue?')) return;
    setHeatSize(newSize);
  };

  // Countdown timer
  useEffect(() => {
    if (!timerRunning || timerSeconds <= 0) { if (timerSeconds <= 0) setTimerRunning(false); return; }
    const t = setTimeout(() => setTimerSeconds(s => s - 1), 1000);
    return () => clearTimeout(t);
  }, [timerRunning, timerSeconds]);

  useEffect(() => {
    if (heatSize === 'All') return;
    if (heatSize === 'planned') {
      const planned = {};
      studentRoster.forEach(s => { planned[s.id] = s.selection_heat || 1; });
      setManualHeats(planned);
      return;
    }
    const size = parseInt(heatSize, 10);
    const sorted = [...studentRoster].sort((a, b) => {
      const vA = (a[sortConfig.key]||'').toString().toLowerCase();
      const vB = (b[sortConfig.key]||'').toString().toLowerCase();
      if (vA < vB) return sortConfig.direction === 'asc' ? -1 : 1;
      if (vA > vB) return sortConfig.direction === 'asc' ?  1 : -1;
      return 0;
    });
    const newHeats = {};
    sorted.forEach((s, idx) => { newHeats[s.id] = Math.floor(idx / size) + 1; });
    setManualHeats(newHeats);
  }, [studentRoster, heatSize, sortConfig]);

  const requestSort = (key) => {
    setSortConfig(prev => ({ key, direction: prev.key === key ? (prev.direction === 'asc' ? 'desc' : 'asc') : 'asc', secondaryKey: key === 'last_name' ? null : 'last_name' }));
  };

  const moveStudentHeat = (id, dir) => setManualHeats(prev => {
    const next = (prev[id] || 1) + dir;
    if (next < 1) return prev;
    return { ...prev, [id]: next };
  });

  const sortedRoster = [...studentRoster].sort((a, b) => {
    const vA = (a[sortConfig.key]||'').toString().toLowerCase();
    const vB = (b[sortConfig.key]||'').toString().toLowerCase();
    if (vA < vB) return sortConfig.direction === 'asc' ? -1 : 1;
    if (vA > vB) return sortConfig.direction === 'asc' ?  1 : -1;
    if (sortConfig.secondaryKey) {
      const sA = (a[sortConfig.secondaryKey]||'').toString().toLowerCase();
      const sB = (b[sortConfig.secondaryKey]||'').toString().toLowerCase();
      if (sA < sB) return -1; if (sA > sB) return 1;
    }
    return 0;
  });

  let groupedRoster = { 1: sortedRoster };
  if (heatSize !== 'All') {
    groupedRoster = {};
    sortedRoster.forEach(s => {
      const h = manualHeats[s.id] || 1;
      if (!groupedRoster[h]) groupedRoster[h] = [];
      groupedRoster[h].push(s);
    });
  }
  const heatKeys = Object.keys(groupedRoster).sort((a, b) => parseInt(a) - parseInt(b));
  const orderedStudents = heatKeys.flatMap(h => groupedRoster[h]);

  const handleScoreChange = (id, val) => {
    setScores(prev => ({ ...prev, [id]: val }));
    setIsDirty(true);
    // A typed time is a real time again
    setAdjustedIds(prev => { if (!prev.has(id)) return prev; const n = new Set(prev); n.delete(id); return n; });
  };

  // --- TIME + POSITION (sprints and middle distance on sports day) ---
  // Middle distance is written minutes.seconds (4.46 = 4 min 46 s), so maths is done in seconds.
  const isTimedRace = !isTrial && activity.scoringType !== 'placing' && (activity.type === 'track' || activity.type === 'long_distance');
  const isMinSec = activity.type === 'long_distance';
  const toSec = v => {
    const n = parseFloat(v);
    if (!isFinite(n) || n <= 0 || n >= HYBRID_POSITION_OFFSET) return null;
    if (!isMinSec) return n;
    const m = Math.floor(n);
    return m * 60 + (n - m) * 100;
  };
  const fromSec = s => {
    if (!isMinSec) return Math.round(s * 1000) / 1000;
    const m = Math.floor(s / 60);
    return Math.round((m + (s - m * 60) / 100) * 10000) / 10000;
  };
  // Positions are within one race: the runner's heat when heats are on, otherwise everyone
  const raceGroupOf = sid => heatSize !== 'All' ? (groupedRoster[manualHeats[sid] || 1] || []) : sortedRoster;
  const rankOf = sid => {
    const mine = toSec(scores[sid]);
    if (mine == null) return null;
    return 1 + raceGroupOf(sid).filter(s => s.id !== sid && (toSec(scores[s.id]) ?? Infinity) < mine).length;
  };
  // Moving a runner to position r gives them a time that produces r: halfway between the runners
  // either side, 1 second ahead of the leader for 1st, or 1 second behind the last for last place.
  // Seconds for finishing position r among the other times (sorted, in seconds), or an error when two of
  // them are tied (or 0.01 s apart) exactly where the athlete would have to go
  const timeForPosition = (others, r) => {
    if (r === 1) return { target: others[0] - 1 > 0 ? others[0] - 1 : others[0] / 2 };
    if (r > others.length) return { target: others[others.length - 1] + 1 };
    const lo = others[r - 2], hi = others[r - 1];
    const mid = Math.round((lo + hi) / 2 * 100) / 100;
    if (mid > lo && mid < hi) return { target: mid };
    const n = others.filter(v => v === lo).length;
    return { error: lo === hi
      ? `Position ${r} isn't available: ${n} ${isRelayActivity ? 'teams' : 'runners'} are tied ahead of it, so the next place is ${others.findIndex(v => v === lo) + n + 1}. Type the time instead.`
      : `No room for position ${r}: the times either side are only 0.01 s apart. Type the time instead.` };
  };
  const handleRankChange = (sid, rankStr) => {
    const r = parseInt(rankStr, 10);
    if (!r || r < 1) return;
    const others = raceGroupOf(sid).filter(s => s.id !== sid).map(s => toSec(scores[s.id])).filter(v => v != null).sort((a, b) => a - b);
    if (others.length === 0) { showToast('Enter at least one other time in this race first, then set positions.', 'error'); return; }
    const { target, error } = timeForPosition(others, r);
    if (error) { showToast(error, 'error'); return; }
    setScores(prev => ({ ...prev, [sid]: String(fromSec(target)) }));
    setAdjustedIds(prev => new Set(prev).add(sid));
    setIsDirty(true);
  };
  const renderRankSelect = (student, size = 'md') => {
    const rank = rankOf(student.id);
    const groupSize = raceGroupOf(student.id).length;
    return (
      <select value={rank ?? ''} onChange={e => handleRankChange(student.id, e.target.value)} disabled={isLocked}
        title="Finishing position — changing it adjusts the time to match"
        className={`${size === 'sm' ? 'w-14 py-3 text-sm' : 'w-16 py-2 text-base'} px-1 border rounded-xl text-center font-bold outline-none focus:ring-2 focus:ring-sky-400 ${adjustedIds.has(student.id) ? 'border-amber-300 bg-amber-50 text-amber-700 dark:bg-amber-900/20 dark:text-amber-300 dark:border-amber-700' : 'border-slate-200 bg-slate-50 dark:bg-slate-700 dark:text-white dark:border-slate-600'}`}>
        <option value="">Pos</option>
        {Array.from({ length: groupSize }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1}</option>)}
      </select>
    );
  };

  // Position only (no time), and placing events: one dropdown per athlete. Two athletes in the same race
  // with the same position are shown in amber so the clash is easy to spot.
  const ordinal = n => (n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : `${n}th`);
  const renderPositionOnly = (student, size = 'md') => {
    const posOf = s => (isPlacingMode ? (parseInt(scores[s.id], 10) || null) : (positionOverrides[s.id] ?? null));
    const pos = posOf(student);
    const group = raceGroupOf(student.id);
    const tied = pos != null && group.some(s => s.id !== student.id && posOf(s) === pos);
    const setPos = v => {
      if (isPlacingMode) handleScoreChange(student.id, v ?? '');
      else { setPositionOverrides(prev => ({ ...prev, [student.id]: v })); setIsDirty(true); }
    };
    return (
      <div className="flex items-center justify-end gap-1.5">
        {tied && <span className="text-xs font-bold text-amber-600 dark:text-amber-400" title="Another athlete in this race has the same position">tie</span>}
        <select value={pos ?? ''} disabled={isLocked} onChange={e => setPos(e.target.value ? parseInt(e.target.value, 10) : null)}
          title={tied ? 'Another athlete in this race has the same position' : 'Finishing position (no time)'}
          className={`${size === 'sm' ? 'w-20 py-3 text-sm' : 'w-24 py-2 text-base'} px-2 border rounded-xl font-bold outline-none focus:ring-2 focus:ring-sky-400 ${tied ? 'border-amber-400 bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300 dark:border-amber-600' : pos ? 'border-sky-300 bg-sky-50 text-sky-700 dark:bg-sky-900/30 dark:text-sky-300 dark:border-sky-700' : 'border-slate-200 bg-slate-50 text-slate-500 dark:bg-slate-700 dark:text-slate-300 dark:border-slate-600'}`}>
          <option value="">Pos</option>
          {Array.from({ length: Math.max(group.length, 6) }, (_, i) => <option key={i + 1} value={i + 1}>{ordinal(i + 1)}</option>)}
        </select>
        {isHybridTrack && (
          <button onClick={() => togglePositionMode(student.id)} title="Enter a time instead" disabled={isLocked}
            className="p-1.5 rounded-lg text-slate-300 hover:text-sky-500 hover:bg-sky-50 dark:hover:bg-sky-900/20 transition-colors touch-manipulation">
            <Timer size={14}/>
          </button>
        )}
      </div>
    );
  };

  // School records during the event. Every result that beats the record from BEFORE the event is flagged
  // (is_new_record, +2) and stores that original record in record_prev. The best of them holds the record;
  // if they are all undone, the original record comes back. Adjusted times and placings never count.
  const recordKey = { school_id: user.school_id, activity_name: (activity.name || '').trim(), age_group: (activity.ageGroup||'').replace(/[\s/\\-]/g,''), gender: activity.gender };
  const isRelayActivity = isRelayAct({ activity_type: activity.type, name: activity.name });
  const holderLabel = s => isRelayActivity ? `${s.house} relay team` : `${s.first_name} ${s.last_name} (${s.house})`;
  const saveRecord = async rec => {
    if (rec) {
      const { error } = await supabase.from('event_records').upsert(rec, { onConflict: 'school_id, activity_name, age_group, gender' });
      if (error) throw error;
    } else {
      const { error } = await supabase.from('event_records').delete().match(recordKey);
      if (error) throw error;
    }
    recordRef.current = rec;
    setCurrentRecord(rec);
    if (refreshRecords) refreshRecords();
  };
  // Before deleting results, keep the pre-event record that any record-breakers among them stored, so the
  // sync can still put it back once they're gone
  const recordPrevsOf = async ids => {
    if (isTrial || !ids.length) return [];
    const { data } = await supabase.from('event_results').select('is_new_record, record_prev')
      .eq('event_activity_id', activity.id).in('student_id', ids);
    return (data || []).filter(r => r.is_new_record && r.record_prev?.record_value != null).map(r => r.record_prev);
  };
  const syncEventRecords = async (deletedPrevs = []) => {
    if (isTrial || activity.scoringType === 'placing') return;
    const lowerIsBetter = isRelayActivity || ['track', 'long_distance', 'relay'].includes(activity.type) || activity.higherIsBetter === false;
    const beats = (a, b) => lowerIsBetter ? a < b : a > b;
    const { data: rows, error } = await supabase.from('event_results')
      .select('student_id, result_value, is_adjusted, is_new_record, record_prev').eq('event_activity_id', activity.id);
    if (error) throw error;
    // The record from before the event: what the breakers stored (the least impressive, if they differ), else the one on file
    const prevs = [...(rows || []).filter(r => r.is_new_record && r.record_prev?.record_value != null).map(r => r.record_prev), ...deletedPrevs];
    const cur = recordRef.current;
    const baseline = prevs.length
      ? prevs.reduce((w, p) => beats(parseFloat(w.record_value), parseFloat(p.record_value)) ? p : w)
      : (cur && parseFloat(cur.record_value) > 0 ? { record_value: cur.record_value, record_holder: cur.record_holder || '' } : null);
    const base = baseline ? parseFloat(baseline.record_value) : null;
    const eligible = base == null ? [] : (rows || []).filter(r => !r.is_adjusted && parseFloat(r.result_value) > 0 && parseFloat(r.result_value) < 9000 && beats(parseFloat(r.result_value), base));
    const elig = new Set(eligible.map(r => r.student_id));
    const toFlag = (rows || []).filter(r => elig.has(r.student_id) && (!r.is_new_record || parseFloat(r.record_prev?.record_value) !== base)).map(r => r.student_id);
    const toClear = (rows || []).filter(r => !elig.has(r.student_id) && r.is_new_record).map(r => r.student_id);
    if (toFlag.length) {
      const { error: e1 } = await supabase.from('event_results').update({ is_new_record: true, record_prev: { record_value: baseline.record_value, record_holder: baseline.record_holder || '' } })
        .eq('event_activity_id', activity.id).in('student_id', toFlag);
      if (e1) throw e1;
    }
    if (toClear.length) {
      const { error: e2 } = await supabase.from('event_results').update({ is_new_record: false, record_prev: null })
        .eq('event_activity_id', activity.id).in('student_id', toClear);
      if (e2) throw e2;
    }
    if (eligible.length) {
      const best = [...eligible].sort((a, b) => lowerIsBetter ? a.result_value - b.result_value : b.result_value - a.result_value)[0];
      let s = studentRoster.find(x => x.id === best.student_id);
      if (!s) { const { data } = await supabase.from('students').select('first_name, last_name, house').eq('id', best.student_id).maybeSingle(); s = data || { first_name: '?', last_name: '', house: '' }; }
      const v = parseFloat(best.result_value);
      const holder = holderLabel(s);
      if (!cur || parseFloat(cur.record_value) !== v || cur.record_holder !== holder) {
        const isBetter = !cur || beats(v, parseFloat(cur.record_value));
        await saveRecord({ ...recordKey, record_value: v, record_holder: holder });
        if (isBetter) showToast(`🏆 NEW RECORD! ${isRelayActivity ? `${s.house} relay team` : s.first_name} set a new record of ${v}!`);
      }
    } else if (baseline && cur && (parseFloat(cur.record_value) !== base || (cur.record_holder || '') !== (baseline.record_holder || ''))) {
      await saveRecord({ ...recordKey, record_value: base, record_holder: baseline.record_holder || '' });
      showToast(`Record undone — back to ${base}${baseline.record_holder ? ` (${baseline.record_holder})` : ''}`, 'warning');
    }
  };

  // --- HIGH JUMP (sports day) ---
  // Each tap saves that athlete straight away, like the field attempts mode.
  // Saves run one after another: quick taps (✗ ✗ ✗) sent at once could reach the database out of order,
  // leaving an older set of marks saved over the newer one
  const hjQueue = React.useRef(Promise.resolve());
  const hjPersist = (sid, marks) => {
    hjQueue.current = hjQueue.current.then(() => hjPersistNow(sid, marks));
    return hjQueue.current;
  };
  const hjPersistNow = async (sid, marks) => {
    const st = hjStats(marks);
    try {
      if (!Object.values(marks).some(m => m)) {
        const prevs = await recordPrevsOf([sid]);
        const { error } = await supabase.from('event_results').delete().eq('event_activity_id', activity.id).eq('student_id', sid);
        if (error) throw error;
        await syncEventRecords(prevs);
      } else {
        const { error } = await supabase.from('event_results').upsert(
          { event_activity_id: activity.id, student_id: sid, result_value: st.best ?? 0, attempts_json: { heights: marks }, recorded_by: user.id },
          { onConflict: 'event_activity_id,student_id' });
        if (error) throw error;
        await syncEventRecords();
      }
      setHjUnsaved(prev => { if (!prev.has(sid)) return prev; const n = new Set(prev); n.delete(sid); return n; });
      setLastSavedTime(new Date());
    } catch (e) {
      console.error('High jump save failed:', e);
      setHjUnsaved(prev => new Set(prev).add(sid));
      showToast(`Not saved: ${e?.message || 'connection problem'} — tap Retry`, 'error');
    }
  };
  // action: 'o' clear, 'x' fail, '-' pass, 'undo' remove the last entry at this height
  // jumpOff: a tied athlete gets one attempt at a height between the tied height and the one they failed
  const hjTap = (sid, action, jumpOff = false) => {
    if (!hjActive || isLocked) return;
    const marks = { ...(hjMarks[sid] || {}) };
    const cur = marks[hjActive] || '';
    if (action === 'undo') {
      const next = cur === '-' ? '' : cur.slice(0, -1);
      if (next) marks[hjActive] = next; else delete marks[hjActive];
    } else if (action === '-') {
      if (cur) return;
      marks[hjActive] = '-';
    } else {
      if (cur === '-' || cur.endsWith('o') || cur.length >= 3 || (jumpOff ? cur.length >= 1 : hjStats(hjMarks[sid] || {}).out)) return;
      marks[hjActive] = cur + action;
    }
    setHjMarks(prev => ({ ...prev, [sid]: marks }));
    hjPersist(sid, marks);
  };
  // Correction: set an athlete's whole result at one height (works at any height, even once they're out)
  const hjSetMark = (sid, h, val) => {
    if (isLocked) return;
    const marks = { ...(hjMarks[sid] || {}) };
    if (val) marks[h] = val; else delete marks[h];
    setHjMarks(prev => ({ ...prev, [sid]: marks }));
    hjPersist(sid, marks);
  };
  const hjClearAll = sid => {
    if (isLocked) return;
    setHjMarks(prev => ({ ...prev, [sid]: {} }));
    hjPersist(sid, {});
  };
  const hjAddHeight = (raw) => {
    const v = parseFloat(raw);
    if (!isFinite(v) || v <= 0 || v > 3) { showToast('Enter a bar height in metres, e.g. 0.90', 'error'); return; }
    const key = v.toFixed(2);
    setHjHeights(prev => prev.includes(key) ? prev : [...prev, key].sort((a, b) => parseFloat(a) - parseFloat(b)));
    setHjActive(key);
    setHjStartInput('');
  };

  // Auto-backup scores to localStorage so a browser crash / network drop doesn't lose unsaved work
  useEffect(() => {
    if (!isDirty || !activity?.id || Object.keys(scores).length === 0) return;
    try {
      localStorage.setItem(`sdp-score-backup-${activity.id}`, JSON.stringify({ scores, savedAt: Date.now() }));
    } catch (e) {}
  }, [scores, isDirty, activity?.id]);

  const handleKeyDown = (e, nextId) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    e.stopPropagation();
    if (nextId) {
      const els = document.querySelectorAll(`[id="score-input-${nextId}"]`);
      const el = Array.from(els).find(el => el.offsetParent !== null);
      if (el) el.focus();
    } else {
      e.target.blur();
    }
  };

  const executeKick = async (status = 'DNS') => {
    const studentId = modalConfig.payload;
    setModalConfig({ isOpen: false, type: null, payload: null });
    try {
      const { data: existing } = await supabase.from('event_absences').select('id').eq('event_activity_id', activity.id).eq('student_id', studentId).maybeSingle();
      let kickErr;
      // school_id is required by the table's row-level security policy
      if (existing) ({ error: kickErr } = await supabase.from('event_absences').update({ absence_status: status }).eq('id', existing.id));
      else          ({ error: kickErr } = await supabase.from('event_absences').insert({ event_activity_id: activity.id, student_id: studentId, absence_status: status, school_id: user.school_id }));
      if (kickErr) throw kickErr;
      setStudentRoster(prev => prev.filter(s => s.id !== studentId));
      setEventAbsentees(prev => [...prev, { id: studentId, status }]);
      showToast(`Marked as ${status}.`);
      fetchRoster(true);
    } catch (e) { console.error('Mark absent failed:', e); showToast(`Couldn't mark as ${status}: ${e?.message || 'database error'}`, 'error'); }
  };

  const executeUndoKick = async (studentId) => {
    try {
      const { error } = await supabase.from('event_absences').delete().eq('event_activity_id', activity.id).eq('student_id', studentId);
      if (error) throw error;
      setEventAbsentees(prev => prev.filter(a => a.id !== studentId));
      showToast('Student restored to roster.');
      fetchRoster(true);
    } catch (e) { console.error('Restore failed:', e); showToast(`Couldn't restore student: ${e?.message || 'database error'}`, 'error'); }
  };

  const handleManualRecordUpdate = async () => {
    if (!(parseFloat(editableRecord.value) > 0)) return;
    const payload = { school_id: user.school_id, activity_name: (activity.name || '').trim(), age_group: (activity.ageGroup||'').replace(/[\s/\\-]/g,''), gender: activity.gender, record_value: parseFloat(editableRecord.value), record_holder: (editableRecord.holder || '').trim() };
    try {
      const { error } = await supabase.from('event_records').upsert(payload, { onConflict: 'school_id, activity_name, age_group, gender' });
      if (error) throw error;
      setCurrentRecord(payload); setIsEditingRecord(false);
      if (refreshRecords) refreshRecords();
      showToast('Record successfully updated!');
    } catch (e) { showToast('Failed to manually update record.', 'error'); }
  };

  const isValidScore = (v) => { const n = parseFloat(v); return isFinite(n) && n >= 0 && n < 100000; };

  const latestEntryRef = React.useRef({});
  latestEntryRef.current = { scores, positionOverrides, manualHeats, adjustedIds };
  const saveResultsRef = React.useRef(null);
  // Sports day: save automatically 2 s after the last change (field attempts and high jump save per entry already)
  useEffect(() => {
    if (isTrial || isHighJumpEvent || activity.attemptsEnabled || !isDirty || isSaving || isLocked || isLoading) return;
    const t = setTimeout(() => saveResultsRef.current?.({ auto: true }), 2000);
    return () => clearTimeout(t);
  }, [isTrial, isHighJumpEvent, activity.attemptsEnabled, isDirty, isSaving, isLocked, isLoading, scores, positionOverrides, manualHeats, adjustedIds]);

  // Relays: a runner swapped into a team after its time was entered takes the team's time, and a runner
  // marked out who already has a saved time triggers a save so that row is removed
  useEffect(() => {
    if (isTrial || !isRelayActivity || isLoading) return;
    const byHouse = {};
    studentRoster.forEach(s => { const h = s.house || 'Unassigned'; (byHouse[h] = byHouse[h] || []).push(s.id); });
    const has = id => scores[id] != null && String(scores[id]).trim() !== '';
    const fill = [];
    Object.values(byHouse).forEach(ids => {
      const src = ids.find(has);
      if (src) ids.filter(id => !has(id)).forEach(id => fill.push([id, scores[src], adjustedIds.has(src)]));
    });
    const absentSaved = eventAbsentees.some(a => savedResults.some(r => r.student_id === a.id));
    if (fill.length === 0 && !absentSaved) return;
    if (fill.length) {
      setScores(prev => { const n = { ...prev }; fill.forEach(([id, v]) => { n[id] = v; }); return n; });
      setAdjustedIds(prev => { const n = new Set(prev); fill.forEach(([id, , adj]) => { if (adj) n.add(id); }); return n; });
    }
    setIsDirty(true);
  }, [isTrial, isRelayActivity, isLoading, studentRoster, eventAbsentees, savedResults]);

  // auto: the background autosave (sports day). It saves quietly and never moves on to the next heat.
  const handleSaveResults = async (opts) => {
    const auto = opts?.auto === true;
    const snapshot = { scores, positionOverrides, manualHeats, adjustedIds };
    // Merge position overrides (position-only students) into a combined result set
    const positionRows = isHybridTrack
      ? Object.entries(positionOverrides).filter(([, v]) => v !== null).map(([id, pos]) => ({ id, value: HYBRID_POSITION_OFFSET + pos }))
      : [];
    const positionIds = new Set(positionRows.map(r => r.id));
    // Relays: a runner marked out loses the team time (their saved row is deleted below)
    const relayDrop = (!isTrial && isRelayActivity) ? new Set(eventAbsentees.map(a => a.id)) : new Set();
    const withScores = Object.keys(scores).filter(id => {
      if (positionIds.has(id) || relayDrop.has(id)) return false;
      const v = scores[id];
      // Heights mode: allow score=0 (attempted but cleared nothing)
      if (isTrial && tScoringMode === 'heights') return v !== undefined && v !== null && v.toString().trim() !== '';
      return v && v.toString().trim() !== '';
    });
    // Saved results whose box has since been emptied: these get deleted (and any record they set undone)
    const rosterIds = new Set(studentRoster.map(s => s.id));
    const cleared = isTrial ? [] : [...new Set(savedResults.map(r => r.student_id))]
      .filter(id => ((rosterIds.has(id) && knownIds.current.has(id)) || relayDrop.has(id)) && !withScores.includes(id) && !positionIds.has(id));
    // Trials: allow saving with 0 scores (bookmarks session so it can be reopened safely)
    if (!isTrial && withScores.length === 0 && positionRows.length === 0 && cleared.length === 0) { if (!auto) showToast('No scores entered.', 'error'); else setIsDirty(false); return; }
    const invalid = withScores.filter(id => !isValidScore(scores[id]));
    if (invalid.length > 0) { if (!auto) showToast('One or more scores are invalid. Check for negative or non-numeric values.', 'error'); return; }
    setIsSaving(true);
    try {
      if (isTrial) {
        const tScoringMode = activity.filters.scoringMode || 'standard';
        if (withScores.length > 0) {
          await supabase.from('trial_results').delete().eq('trial_id', activity.trialData.id).eq('activity_name', activity.filters.customActivityName).in('student_id', withScores);
          const rows = withScores.map(sid => {
            let attJson = null;
            if (tScoringMode === 'best_of_n') attJson = trialAttempts[sid] || null;
            else if (tScoringMode === 'heights') attJson = { heights: heightResults[sid] || {}, jumpOff: jumpOffScores[sid] || null };
            return { trial_id: activity.trialData.id, student_id: sid, activity_name: activity.filters.customActivityName, result_value: parseFloat(scores[sid]), unit: activity.filters.unit, attempts_json: attJson };
          });
          const { error: trialErr } = await supabase.from('trial_results').upsert(rows, { onConflict: 'trial_id, student_id, activity_name' });
          if (trialErr) throw trialErr;
          // Verify the write actually persisted (guards against silent failures during DB outages)
          const { count: verifyCount } = await supabase.from('trial_results').select('*', { count: 'exact', head: true }).eq('trial_id', activity.trialData.id).eq('activity_name', activity.filters.customActivityName).in('student_id', withScores);
          if (verifyCount === null || verifyCount < withScores.length) throw new Error(`Verification failed: expected ${withScores.length} rows, found ${verifyCount ?? 0}`);
        }
        // Always persist session metadata (filters + scoring config) — even with 0 scores
        await supabase.from('trial_activity_sessions').upsert({
          trial_id:      activity.trialData.id,
          activity_name: activity.filters.customActivityName,
          unit:          activity.filters.unit,
          filters_json:  { ageGroup: activity.filters.ageGroup, gender: activity.filters.gender, house: activity.filters.house, className: activity.filters.className },
          scoring_mode:  tScoringMode,
          num_attempts:  activity.filters.numAttempts || 3,
          heights_json:       activity.filters.heights || null,
          event_activity_id:  activity.filters.eventActivityId || null,
          updated_at:         new Date().toISOString(),
        }, { onConflict: 'trial_id, activity_name' });
        // Clear localStorage backup — data is now safely in DB
        try { if (trialBackupKey) localStorage.removeItem(trialBackupKey); } catch (e) {}
        setSaveError(null);
        showToast(withScores.length > 0 ? `Saved ${withScores.length} trial records!` : 'Session bookmarked — no scores yet');
      } else if (isPlacingMode) {
        const rows = withScores.map(sid => ({ event_activity_id: activity.id, student_id: sid, result_value: parseFloat(scores[sid]), recorded_by: user.id, is_new_record: false }));
        if (rows.length > 0) {
          const { error: placeErr } = await supabase.from('event_results').upsert(rows, { onConflict: 'event_activity_id,student_id' });
          if (placeErr) throw placeErr;
        }
        if (cleared.length > 0) {
          const { error: delErr } = await supabase.from('event_results').delete().eq('event_activity_id', activity.id).in('student_id', cleared);
          if (delErr) throw delErr;
        }
        if (!auto) showToast(`Saved ${rows.length} placing results!`);
      } else {
        const isTrack = activity.type === 'track';
        // Sprint results remember their heat so house points can score the championship heat separately
        const heatFields = sid => ({
          ...(isTrack ? { heat: heatSize !== 'All' ? (manualHeats[sid] || 1) : null } : {}),
          ...((isTimedRace || isRelayActivity) ? { is_adjusted: adjustedIds.has(sid) } : {}),
        });
        const rows = withScores.map(sid =>
          ({ event_activity_id: activity.id, student_id: sid, result_value: parseFloat(scores[sid]), recorded_by: user.id, ...heatFields(sid) }));

        // Append position-only entries (encoded as 9000 + placing so they rank below all timed runners)
        positionRows.forEach(({ id, value }) => {
          rows.push({ event_activity_id: activity.id, student_id: id, result_value: value, recorded_by: user.id, ...heatFields(id) });
        });

        // FIX: Set the record flag exactly once (removed the duplicate block that was below the upsert)
        // Save results first — only update the record if the save succeeds
        if (rows.length > 0) {
          const { error: resultsErr } = await supabase.from('event_results').upsert(rows, { onConflict: 'event_activity_id,student_id' });
          if (resultsErr) throw resultsErr;
          // Verify the write actually persisted (guards against silent failures during DB outages)
          const { count: verifyCount } = await supabase.from('event_results').select('*', { count: 'exact', head: true }).eq('event_activity_id', activity.id).in('student_id', rows.map(r => r.student_id));
          if (verifyCount === null || verifyCount < rows.length) throw new Error(`Verification failed: expected ${rows.length} rows, found ${verifyCount ?? 0}`);
        }
        // Emptied boxes: delete the result (the record sync below undoes any record it set)
        let deletedPrevs = [];
        if (cleared.length > 0) {
          deletedPrevs = await recordPrevsOf(cleared);
          const { error: delErr } = await supabase.from('event_results').delete().eq('event_activity_id', activity.id).in('student_id', cleared);
          if (delErr) throw delErr;
        }

        const posCount = positionRows.length;
        const timeCount = withScores.length;
        if (!auto) showToast(isRelayActivity ? 'Relay times saved.' : `Saved ${timeCount} time${timeCount !== 1 ? 's' : ''}${posCount > 0 ? ` + ${posCount} position${posCount !== 1 ? 's' : ''}` : ''}.`);

        // Records: flag every result under the record from before the event; the best holds it
        try {
          await syncEventRecords(deletedPrevs);
        } catch (recErr) {
          console.error('Record update failed:', recErr);
          showToast(`Results saved, but the record couldn't be updated: ${recErr?.message || 'database error'}`, 'error');
        }
      }
    } catch (err) { console.error(err); setSaveError(navigator.onLine === false ? 'No internet connection — scores NOT saved. Reconnect and tap Save again.' : 'Save failed (server error) — scores NOT saved. Please tap Save again.'); return; } finally { setIsSaving(false); }

    // Only mark clean if nothing was typed while this save was running (otherwise autosave goes again)
    const latest = latestEntryRef.current;
    const unchanged = latest.scores === snapshot.scores && latest.positionOverrides === snapshot.positionOverrides
      && latest.manualHeats === snapshot.manualHeats && latest.adjustedIds === snapshot.adjustedIds;
    if (unchanged) {
      try { localStorage.removeItem(`sdp-score-backup-${activity.id}`); } catch (e) {}
      setIsDirty(false);
    }
    setSaveError(null);
    setLastSavedTime(new Date());
    [...withScores, ...positionRows.map(r => r.id)].forEach(id => knownIds.current.add(id));
    setSavedStudentIds(prev => {
      const next = new Set([...prev, ...withScores, ...positionRows.map(r => r.id)]);
      cleared.forEach(id => next.delete(id));
      return next;
    });

    // Advance to next heat automatically (only when Save Heat is pressed)
    if (!auto && heatSize !== 'All') {
      setSavedHeats(prev => new Set([...prev, activeHeat]));
      const nextHeat = activeHeat + 1;
      if (groupedRoster[nextHeat]) {
        setActiveHeat(nextHeat);
        setTimerSeconds(timerPreset);
        setTimerRunning(true);
      }
    }
  };

  saveResultsRef.current = handleSaveResults;

  const handleFlagSubmit = async () => {
    if (!flagMessage.trim()) { showToast('Please describe the issue', 'error'); return; }
    try {
      await supabase.from('event_flags').insert({
        school_id: user.school_id, event_activity_id: activity.id,
        staff_id: user.id, message: flagMessage.trim(), flag_type: flagType, status: 'open',
      });
      showToast('Issue flagged to organiser');
    } catch {
      showToast('Could not send flag — check your connection', 'error');
    }
    setShowFlagModal(false); setFlagMessage(''); setFlagType('issue');
  };

  // --- MULTI-ATTEMPT HELPERS ---
  // Field events with attempts (long jump, shotput): one row per athlete, attempts side by side.
  // Each attempt saves when the cell is left; "F" or "X" records a foul.
  const attHigherIsBetter = activity.higherIsBetter ?? true;
  const attKey = (n, sid) => `${n}_${sid}`;
  const bestFrom = (atts, sid) => {
    const values = Array.from({ length: activity.maxAttempts || 3 }, (_, i) => atts[attKey(i + 1, sid)])
      .filter(a => a && !a.isFoul && a.value != null).map(a => parseFloat(a.value));
    if (values.length === 0) return null;
    return attHigherIsBetter ? Math.max(...values) : Math.min(...values);
  };
  const attText = a => a ? (a.isFoul ? 'F' : String(a.value)) : '';

  const commitAttempt = async (sid, n) => {
    const key = attKey(n, sid);
    if (attDrafts[key] === undefined) return;
    const raw = attDrafts[key].trim();
    const prev = attempts[key];
    const clearDraft = () => setAttDrafts(d => { const { [key]: _, ...rest } = d; return rest; });
    if (raw.toUpperCase() === attText(prev).toUpperCase()) { clearDraft(); return; }
    let next = null;
    if (/^[fx]$/i.test(raw)) {
      next = { value: null, isFoul: true, attemptNumber: n, attemptType: 'normal', tiebreakRound: null };
    } else if (raw !== '') {
      const v = parseFloat(raw.replace(',', '.'));
      if (!isFinite(v) || v <= 0 || v > 100) { showToast(`Enter a result in ${attUnit}, or F for a foul`, 'error'); return; }
      next = { value: v, isFoul: false, attemptNumber: n, attemptType: 'normal', tiebreakRound: null };
    }
    const before = attempts;
    const updated = { ...attempts };
    if (next) updated[key] = next; else delete updated[key];
    setAttempts(updated);
    clearDraft();
    try {
      // activity_attempts has no unique key on (activity, student, attempt) to upsert against,
      // so replace the attempt: remove whatever is stored for it, then insert the new value
      const { error: delErr } = await supabase.from('activity_attempts').delete()
        .eq('activity_id', activity.id).eq('student_id', sid).eq('attempt_number', n);
      if (delErr) throw delErr;
      if (next) {
        const { error } = await supabase.from('activity_attempts').insert({
          school_id: user.school_id, activity_id: activity.id, student_id: sid, attempt_number: n,
          value: next.value, is_foul: next.isFoul, attempt_type: 'normal', tiebreak_round: null, recorded_by: user.id,
        });
        if (error) throw error;
      }
      const best = bestFrom(updated, sid);
      if (best != null) {
        // is_new_record is left out so a record already earned isn't wiped by a later attempt
        // Every attempt is kept on the result so a tie on the best goes to the next-best attempt
        const all = Array.from({ length: activity.maxAttempts || 3 }, (_, i) => updated[attKey(i + 1, sid)])
          .map(a => (a && !a.isFoul && a.value != null ? parseFloat(a.value) : null));
        const { error } = await supabase.from('event_results').upsert(
          { event_activity_id: activity.id, student_id: sid, result_value: best, attempts_json: { attempts: all }, recorded_by: user.id },
          { onConflict: 'event_activity_id,student_id' });
        if (error) throw error;
        setScores(p => ({ ...p, [sid]: best }));
        await syncEventRecords();
      } else {
        // Only fouls (or nothing) left: the athlete has no valid result
        const prevs = await recordPrevsOf([sid]);
        const { error } = await supabase.from('event_results').delete().eq('event_activity_id', activity.id).eq('student_id', sid);
        if (error) throw error;
        await syncEventRecords(prevs);
        setScores(p => { const { [sid]: _, ...rest } = p; return rest; });
      }
      setAttFailed(f => { if (!f.has(key)) return f; const s = new Set(f); s.delete(key); return s; });
      setLastSavedTime(new Date());
    } catch (e) {
      console.error('Attempt save failed:', e);
      setAttempts(before);
      setAttDrafts(d => ({ ...d, [key]: raw }));
      setAttFailed(f => new Set(f).add(key));
      showToast(`Not saved: ${e?.message || 'connection problem'} — click the red box and press Enter to retry`, 'error');
    }
  };
  // --- END MULTI-ATTEMPT HELPERS ---

  const handleClose = () => {
    if (isDirty) { setShowUnsavedWarning(true); return; }
    if (isTrial && activity.refreshHistoryCallback) activity.refreshHistoryCallback();
    onClose();
  };
  const confirmClose = () => {
    setShowUnsavedWarning(false);
    // Discard backup when user explicitly chooses to close without saving
    try { if (trialBackupKey) localStorage.removeItem(trialBackupKey); } catch (e) {}
    if (isTrial && activity.refreshHistoryCallback) activity.refreshHistoryCallback();
    onClose();
  };

  const isPlacingMode = !isTrial && activity.scoringType === 'placing';
  const isTrack = isTrial ? activity.filters.unit === 'seconds' : activity.type === 'track';
  const isHybridTrack = !isTrial && isTrack && !isPlacingMode; // track events support optional position fallback per student
  const labelForUnit = u => u === 'seconds' ? 'Secs' : u === 'minutes' ? 'Mins' : u === 'cm' ? 'cm' : 'Meters';
  const unitLabel = isPlacingMode ? 'Place'
    : isTrial ? labelForUnit(activity.filters.unit)
    : isTrack ? 'Secs'
    : labelForUnit(activity.unit || (activity.type === 'long_distance' ? 'minutes' : 'm'));
  const HYBRID_POSITION_OFFSET = 9000; // values >= this are position-only entries, not times
  const attUnit = activity.unit || (isTrack ? 'seconds' : 'm');

  // Shared by every sports day entry layout
  const kickModal = modalConfig.isOpen && modalConfig.type === 'kick' && (
    <div className="fixed inset-0 bg-slate-900/70 backdrop-blur-sm flex items-center justify-center z-50 p-4">
      <div className="bg-white dark:bg-slate-800 rounded-2xl shadow-2xl max-w-xs w-full border border-slate-200 dark:border-slate-700 p-6">
        <h3 className="text-lg font-bold text-slate-900 dark:text-white mb-1">Mark Student Out</h3>
        <p className="text-sm text-slate-500 dark:text-slate-400 mb-5">Choose a reason for removing this student from the roster.</p>
        <div className="grid grid-cols-3 gap-3 mb-5">
          {[['DNS','Did Not Start','slate'],['DNF','Did Not Finish','amber'],['DQ','Disqualified','purple']].map(([code, label, color]) => (
            <button key={code} onClick={() => executeKick(code)}
              className={`flex flex-col items-center gap-1.5 p-3 rounded-xl border-2 font-bold transition-colors
                ${color === 'slate' ? 'border-slate-300 hover:border-slate-500 hover:bg-slate-50 dark:border-slate-600 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200' :
                  color === 'amber' ? 'border-amber-300 hover:border-amber-500 hover:bg-amber-50 dark:border-amber-700 dark:hover:bg-amber-900/20 text-amber-700 dark:text-amber-300' :
                  'border-purple-300 hover:border-purple-500 hover:bg-purple-50 dark:border-purple-700 dark:hover:bg-purple-900/20 text-purple-700 dark:text-purple-300'}`}>
              <span className="text-lg font-black">{code}</span>
              <span className="text-[10px] font-semibold text-center leading-tight opacity-70">{label}</span>
            </button>
          ))}
        </div>
        <button onClick={() => setModalConfig({ isOpen: false, type: null, payload: null })}
          className="w-full py-2 text-sm text-slate-500 hover:text-slate-700 dark:hover:text-slate-300 font-medium">Cancel</button>
      </div>
    </div>
  );
  const excludedBar = !isTrial && eventAbsentees.length > 0 && (
    <div className="bg-red-50 dark:bg-red-900/20 border-t border-red-100 dark:border-red-900/40 p-3 text-xs flex flex-wrap gap-2 items-center rounded-b-xl">
      <span className="font-bold text-red-800 dark:text-red-300">Excluded:</span>
      {eventAbsentees.map(({ id, status }) => {
        const s = kickedNamesCache[id] || { first_name: 'Unknown', last_name: 'Student' };
        const statusColor = status === 'DQ' ? 'text-purple-600 border-purple-200 bg-white' : status === 'DNF' ? 'text-amber-600 border-amber-200 bg-white' : 'text-red-600 border-red-200 bg-white';
        return (
          <button key={id} onClick={() => executeUndoKick(id)} className={`flex items-center gap-1 border px-2 py-1 rounded hover:opacity-80 transition-colors ${statusColor}`} title="Tap to restore">
            <UserPlus size={12}/> {s.first_name} {s.last_name.charAt(0) ? s.last_name.charAt(0)+'.' : ''} <span className="font-bold ml-0.5">· {status}</span>
          </button>
        );
      })}
    </div>
  );
  const flagModal = showFlagModal && (
    <div className="fixed inset-0 bg-slate-900/70 backdrop-blur-sm flex items-center justify-center z-50 p-4">
      <div className="bg-white dark:bg-slate-800 rounded-2xl shadow-2xl max-w-sm w-full border border-slate-200 dark:border-slate-700 p-6 space-y-4">
        <div className="flex items-center gap-3">
          <div className="p-2 bg-amber-100 dark:bg-amber-900/30 rounded-xl"><AlertCircle size={20} className="text-amber-600"/></div>
          <h3 className="text-lg font-bold text-slate-900 dark:text-white">Flag an Issue</h3>
        </div>
        <div className="grid grid-cols-2 gap-2">
          {[['injury','Injury'],['equipment','Equipment'],['delay','Delay'],['issue','Other Issue']].map(([val, label]) => (
            <button key={val} onClick={() => setFlagType(val)}
              className={`py-2.5 rounded-xl text-sm font-semibold border transition-colors ${flagType === val ? 'bg-amber-500 text-white border-amber-500' : 'bg-slate-50 dark:bg-slate-700 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-600 hover:bg-slate-100'}`}>
              {label}
            </button>
          ))}
        </div>
        <textarea value={flagMessage} onChange={e => setFlagMessage(e.target.value)} placeholder="Describe what's happening..." rows={3}
          className="w-full px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-xl outline-none focus:ring-2 focus:ring-amber-400 resize-none text-sm dark:bg-slate-700 dark:text-white"/>
        <div className="flex gap-3">
          <Button variant="secondary" onClick={() => { setShowFlagModal(false); setFlagMessage(''); }} className="flex-1">Cancel</Button>
          <button onClick={handleFlagSubmit} className="flex-1 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-600 text-white font-semibold text-sm transition-colors">Send to Organiser</button>
        </div>
      </div>
    </div>
  );
  // Points each athlete currently earns from the SAVED results — the same calculation as Live Standings
  const rosterById = Object.fromEntries(studentRoster.map(s => [s.id, s]));
  const scoredSaved = isTrial ? [] : scoreActivityResults({ activity_type: activity.type, higher_is_better: activity.higherIsBetter, name: activity.name },
    savedResults.map(r => ({ ...r, students: rosterById[r.student_id] || null })));
  const pointsBySid = Object.fromEntries(scoredSaved.map(r => [r.student_id, r]));
  const pointsCell = sid => {
    const r = pointsBySid[sid];
    if (!r) return <span className="text-slate-300 dark:text-slate-600">—</span>;
    const pts = isRelayActivity ? r.team_points : r.calculated_points;
    return (
      <span className="inline-flex items-center gap-1 font-bold text-slate-800 dark:text-slate-100" title={`${pts} points${isRelayActivity ? ' for the house team (counted once)' : ''}${r.is_new_record ? ` (includes +${RECORD_BONUS_POINTS} record bonus)` : ''}${!isRelayActivity && activity.type === 'track' && r.heat > 1 ? ' (later heat: 1 point)' : ''}`}>
        {pts}{r.is_new_record && <Trophy size={12} className="text-amber-500"/>}
      </span>
    );
  };
  const houseTotals = (() => {
    const t = {};
    const houseOf = Object.fromEntries(studentRoster.map(s => [s.id, s.house]));
    scoredSaved.forEach(r => { const h = houseOf[r.student_id] || 'Other'; t[h] = (t[h] || 0) + r.calculated_points; });
    return Object.entries(t).sort((a, b) => b[1] - a[1]);
  })();
  const pointsBar = !isTrial && houseTotals.length > 0 && (
    <div className="flex items-center gap-x-4 gap-y-1 flex-wrap text-sm px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700">
      <span className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">Saved points</span>
      {houseTotals.map(([h, p]) => (
        <span key={h} className="inline-flex items-center gap-1.5 text-slate-700 dark:text-slate-200">
          <span className={`inline-block w-2.5 h-2.5 rounded-full ${getHouseColor(h, houseColors)}`}/>{h} <b>{p}</b>
        </span>
      ))}
      <span className="text-xs text-slate-400">{scoredSaved.length} result{scoredSaved.length !== 1 ? 's' : ''}{scoredSaved.some(r => r.is_new_record) ? ` · incl. +${RECORD_BONUS_POINTS} record bonus` : ''}</span>
    </div>
  );
  const flagButton = !isTrial && (
    <button onClick={() => setShowFlagModal(true)} className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-semibold text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/30 hover:bg-amber-100 dark:hover:bg-amber-900/50 border border-amber-200 dark:border-amber-700 transition-colors">
      <AlertCircle size={15}/> Flag Issue
    </button>
  );
  const kickButton = sid => !isTrial && !isLocked && (
    <button onClick={() => setModalConfig({ isOpen: true, type: 'kick', payload: sid })} title="Mark DNS/DNF/DQ"
      className="p-1.5 text-slate-300 hover:text-red-500 transition-colors touch-manipulation flex-shrink-0">
      <UserMinus size={16}/>
    </button>
  );

  // --- RELAY UI (sports day) ---
  // One time per house team. Results are still stored per runner (each runner gets the team time), and
  // scoring counts each house once: 7 / 5 / 3.
  if (isRelayActivity && !isTrial && !isPlacingMode) {
    const teams = Object.entries(studentRoster.reduce((m, s) => { const h = s.house || 'Unassigned'; (m[h] = m[h] || []).push(s); return m; }, {}))
      .map(([house, runners]) => ({ house, runners: [...runners].sort((a, b) => (a.best_trial_score ?? 999) - (b.best_trial_score ?? 999) || byName(a, b)) }))
      .sort((a, b) => a.house.localeCompare(b.house));
    const teamRaw = t => { const r = t.runners.find(s => scores[s.id] != null && String(scores[s.id]).trim() !== ''); return r ? String(scores[r.id]) : ''; };
    const teamSec = t => { const n = parseFloat(teamRaw(t)); return isFinite(n) && n > 0 && n < HYBRID_POSITION_OFFSET ? n : null; };
    const teamPosOnly = t => { const n = parseFloat(teamRaw(t)); return n >= HYBRID_POSITION_OFFSET ? n - HYBRID_POSITION_OFFSET : null; };
    const teamRank = t => {
      const p = teamPosOnly(t); if (p != null) return p;
      const mine = teamSec(t); if (mine == null) return null;
      return 1 + teams.filter(o => o !== t && (teamSec(o) ?? Infinity) < mine).length;
    };
    const teamAdjusted = t => t.runners.some(s => adjustedIds.has(s.id));
    const setTeam = (t, val, adjusted) => {
      setScores(prev => { const n = { ...prev }; t.runners.forEach(s => { n[s.id] = val; }); return n; });
      setAdjustedIds(prev => { const n = new Set(prev); t.runners.forEach(s => { if (adjusted) n.add(s.id); else n.delete(s.id); }); return n; });
      setIsDirty(true);
    };
    // Picking a position: with other times entered, the team gets a time that produces that position
    // (marked adjusted, so it can't set a record); with no times at all it is stored as a position only.
    const setTeamRank = (t, rStr) => {
      const r = parseInt(rStr, 10); if (!r) return;
      const others = teams.filter(o => o !== t).map(teamSec).filter(v => v != null).sort((a, b) => a - b);
      if (others.length === 0) { setTeam(t, String(HYBRID_POSITION_OFFSET + r), true); return; }
      const { target, error } = timeForPosition(others, r);
      if (error) { showToast(error, 'error'); return; }
      setTeam(t, String(Math.round(target * 1000) / 1000), true);
    };
    const teamPointsId = t => (t.runners.find(s => pointsBySid[s.id]) || {}).id;

    return (
      <div className="space-y-4 relative">
        <ConfirmModal isOpen={showUnsavedWarning} title="Unsaved Times" message="You have relay times that haven't been saved yet. Leave anyway?"
          confirmText="Leave" onConfirm={confirmClose} onCancel={() => setShowUnsavedWarning(false)}/>
        {kickModal}
        {flagModal}
        <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-700 pb-4 gap-3 flex-wrap">
          <div className="flex items-center gap-3">
            <Button onClick={handleClose} variant="secondary" className="!px-3 !py-2"><ArrowLeft size={18}/></Button>
            <div>
              <h2 className="text-xl font-bold text-slate-900 dark:text-white">{activity.name}</h2>
              <p className="text-sm text-slate-500 dark:text-slate-400">
                {activity.ageGroup} {activity.gender} · RELAY · one time per house
                {currentRecord && <span className="ml-2 text-amber-600 dark:text-amber-400">Record {currentRecord.record_value}s{currentRecord.record_holder ? ` (${currentRecord.record_holder})` : ''}</span>}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 flex-wrap justify-end">
            {isLocked && <span className="text-xs text-amber-600 dark:text-amber-400 flex items-center gap-1"><Lock size={11}/> Event locked by organiser</span>}
            {flagButton}
            {lastSavedTime && !isDirty && !saveError && <span className="text-xs text-emerald-600 dark:text-emerald-400 flex items-center gap-1"><CheckCircle2 size={11}/> Saved {lastSavedTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>}
            {isDirty && !saveError && <span className="text-xs text-slate-400 flex items-center gap-1"><Loader2 size={11} className={isSaving ? 'animate-spin' : ''}/> {isSaving ? 'Saving…' : 'Autosaving…'}</span>}
            <Button onClick={handleSaveResults} variant="primary" disabled={isSaving || isLoading || studentRoster.length === 0 || isLocked}>
              {isSaving ? <><Loader2 className="animate-spin" size={18}/> Saving...</> : <><Save size={18}/> Save</>}
            </Button>
          </div>
        </div>

        {saveError && (
          <div className="flex items-center gap-3 bg-red-50 dark:bg-red-900/30 border border-red-300 dark:border-red-700 rounded-xl px-4 py-3">
            <AlertTriangle size={20} className="text-red-600 dark:text-red-400 shrink-0"/>
            <p className="flex-1 text-sm font-semibold text-red-700 dark:text-red-300">{saveError}</p>
            <button onClick={handleSaveResults} disabled={isSaving} className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white text-sm font-bold rounded-lg transition-colors shrink-0">
              {isSaving ? 'Retrying…' : 'Retry Save'}
            </button>
          </div>
        )}

        {isLoading ? (
          <div className="text-center py-12"><Loader2 className="animate-spin mx-auto text-slate-400" size={28}/></div>
        ) : teams.length === 0 ? (
          <p className="text-center py-12 text-slate-500 text-sm">No teams yet. Relay teams come from the sprint trial times.</p>
        ) : (
          <div className="grid gap-3 md:grid-cols-3">
            {teams.map(t => {
              const rank = teamRank(t);
              const posOnly = teamPosOnly(t) != null;
              const adj = teamAdjusted(t);
              const pid = teamPointsId(t);
              return (
                <div key={t.house} className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white/80 dark:bg-slate-800/60 p-3 space-y-3">
                  <div className="flex items-center gap-2">
                    <span className={`inline-block w-3 h-3 rounded-full ${getHouseColor(t.house, houseColors)}`}/>
                    <span className="font-bold text-slate-900 dark:text-white flex-1">{t.house}</span>
                    {rank && <span className="text-sm font-bold text-sky-600 dark:text-sky-400">#{rank}</span>}
                    <span className="text-xs text-slate-400">{pid ? pointsCell(pid) : '—'} pts</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <select value={rank ?? ''} onChange={e => setTeamRank(t, e.target.value)} disabled={isLocked}
                      title="Finishing position — changing it adjusts the time to match"
                      className={`w-16 px-1 py-2 border rounded-xl text-center font-bold outline-none focus:ring-2 focus:ring-sky-400 ${adj ? 'border-amber-300 bg-amber-50 text-amber-700 dark:bg-amber-900/20 dark:text-amber-300 dark:border-amber-700' : 'border-slate-200 bg-slate-50 dark:bg-slate-700 dark:text-white dark:border-slate-600'}`}>
                      <option value="">Pos</option>
                      {teams.map((_, i) => <option key={i + 1} value={i + 1}>{i + 1}</option>)}
                    </select>
                    <input type="number" inputMode="decimal" step="any" disabled={isLocked}
                      value={posOnly ? '' : teamRaw(t)} placeholder={posOnly ? 'no time' : '0.00'}
                      onChange={e => setTeam(t, e.target.value, false)}
                      className={`flex-1 min-w-0 px-3 py-2 border rounded-xl focus:ring-2 focus:ring-sky-400 outline-none text-right font-mono text-base dark:text-white [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none ${adj ? 'border-amber-300 bg-amber-50 dark:bg-amber-900/20 dark:border-amber-700' : 'border-slate-200 dark:border-slate-600 bg-slate-50 dark:bg-slate-700'}`}/>
                    <span className="text-xs text-slate-400 font-medium w-8">{adj ? <span className="text-amber-600 font-bold">adj</span> : 'Secs'}</span>
                  </div>
                  <div className="space-y-0.5">
                    {t.runners.map((s, i) => (
                      <div key={s.id} className="flex items-center gap-2 text-sm">
                        <span className="w-4 text-xs text-slate-400">{i + 1}</span>
                        <span className="flex-1 truncate text-slate-700 dark:text-slate-200">{s.first_name} {s.last_name}</span>
                        <span className="text-xs text-slate-400">{s.class}</span>
                        {kickButton(s.id)}
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {excludedBar}
        {pointsBar}
      </div>
    );
  }

  // --- HIGH JUMP UI (sports day) ---
  if (isHighJumpEvent) {
    const stats = Object.fromEntries(studentRoster.map(s => [s.id, hjStats(hjMarks[s.id] || {})]));
    const competing = studentRoster.filter(s => Object.values(hjMarks[s.id] || {}).some(m => m && m !== '-'));
    // Only athletes who have cleared a height are placed
    const ranked = competing.filter(s => stats[s.id].best != null).sort((a, b) => hjCompare(stats[a.id], stats[b.id]) || byName(a, b));
    const rankMap = {};
    ranked.forEach((s, i) => {
      const prev = ranked[i - 1];
      rankMap[s.id] = prev && hjCompare(stats[prev.id], stats[s.id]) === 0 ? rankMap[prev.id] : i + 1;
    });
    const nextHeight = hjHeights.length ? (parseFloat(hjHeights[hjHeights.length - 1]) + 0.05).toFixed(2) : null;
    const cur = sid => (hjMarks[sid] || {})[hjActive] || '';
    const jumpOffIds = new Set(scoredSaved.filter(r => r.needs_jumpoff).map(r => r.student_id));
    const jumpOffTurn = sid => jumpOffIds.has(sid) && !cur(sid);
    const stillToJump = sid => { const c = cur(sid); return !stats[sid].out && c !== '-' && !c.endsWith('o') && c.length < 3; };
    const ordered = [...studentRoster].sort((a, b) => (Number(jumpOffIds.has(b.id)) - Number(jumpOffIds.has(a.id))) || (Number(stillToJump(b.id)) - Number(stillToJump(a.id))) || byHouseThenName(a, b));
    const jumpOffGroups = (() => {
      const g = {};
      scoredSaved.filter(r => r.needs_jumpoff).forEach(r => { (g[r.place] = g[r.place] || []).push(r); });
      return Object.values(g);
    })();
    const markBoxes = sid => {
      const c = cur(sid);
      if (c === '-') return <span className="text-xs font-bold text-slate-400 px-2">Passed</span>;
      return (
        <div className="flex gap-1">
          {[0, 1, 2].map(i => {
            const ch = c[i];
            return (
              <span key={i} className={`w-7 h-7 rounded-md flex items-center justify-center text-sm font-black ${ch === 'o' ? 'bg-emerald-500 text-white' : ch === 'x' ? 'bg-red-500 text-white' : 'bg-slate-100 dark:bg-slate-700 text-slate-300'}`}>
                {ch === 'o' ? '✓' : ch === 'x' ? '✗' : i + 1}
              </span>
            );
          })}
        </div>
      );
    };
    const fmtStats = st => st.best != null ? `${st.best.toFixed(2)}m · ${st.failsAtBest}/${st.totalFails} fails` : (st.totalFails ? `no clearance · ${st.totalFails} fails` : '');

    return (
      <div className="space-y-4 relative">
        {kickModal}
        {flagModal}
        <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-700 pb-4 gap-3 flex-wrap">
          <div className="flex items-center gap-3">
            <Button onClick={handleClose} variant="secondary" className="!px-3 !py-2"><ArrowLeft size={18}/></Button>
            <div>
              <h2 className="text-xl font-bold text-slate-900 dark:text-white">{activity.name}</h2>
              <p className="text-sm text-slate-500 dark:text-slate-400">
                {activity.ageGroup} {activity.gender} · HIGH JUMP
                {currentRecord && <span className="ml-2 text-amber-600 dark:text-amber-400">Record {currentRecord.record_value}m{currentRecord.record_holder ? ` (${currentRecord.record_holder})` : ''}</span>}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {isLocked && <span className="text-xs text-amber-600 dark:text-amber-400 flex items-center gap-1"><Lock size={11}/> Event locked by organiser</span>}
            {flagButton}
            {lastSavedTime && hjUnsaved.size === 0 && <span className="text-xs text-emerald-600 dark:text-emerald-400 flex items-center gap-1"><CheckCircle2 size={11}/> Saved {lastSavedTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>}
          </div>
        </div>

        {hjUnsaved.size > 0 && (
          <div className="flex items-center gap-3 bg-red-50 dark:bg-red-900/30 border border-red-300 dark:border-red-700 rounded-xl px-4 py-3">
            <AlertTriangle size={20} className="text-red-600 dark:text-red-400 shrink-0"/>
            <p className="flex-1 text-sm font-semibold text-red-700 dark:text-red-300">{hjUnsaved.size} athlete{hjUnsaved.size !== 1 ? 's' : ''} not saved — check the connection.</p>
            <button onClick={() => [...hjUnsaved].forEach(sid => hjPersist(sid, hjMarks[sid] || {}))}
              className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white text-sm font-bold rounded-lg transition-colors shrink-0">Retry</button>
          </div>
        )}

        {/* Bar heights */}
        <div className="bg-white/60 dark:bg-slate-800/60 border border-white/80 dark:border-slate-700 rounded-xl p-3 space-y-2">
          <p className="text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider">Bar height</p>
          {hjHeights.length === 0 ? (
            <div className="flex gap-2">
              <input type="number" inputMode="decimal" step="0.01" placeholder="Starting height, e.g. 0.80" value={hjStartInput}
                onChange={e => setHjStartInput(e.target.value)} onKeyDown={e => e.key === 'Enter' && hjAddHeight(hjStartInput)}
                className="flex-1 px-3 py-2.5 border border-slate-300 dark:border-slate-600 rounded-lg outline-none bg-white dark:bg-slate-700 dark:text-white text-sm"/>
              <button onClick={() => hjAddHeight(hjStartInput)} disabled={isLocked}
                className="px-4 py-2.5 bg-sky-500 hover:bg-sky-600 text-white rounded-lg text-sm font-semibold transition-colors">Start</button>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2 items-center">
              {hjHeights.map(h => (
                <button key={h} onClick={() => setHjActive(h)}
                  className={`px-3 py-2 rounded-lg text-sm font-bold font-mono transition-colors ${hjActive === h ? 'bg-sky-500 text-white shadow' : 'bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-600'}`}>
                  {h}m
                </button>
              ))}
              {!isLocked && (
                <button onClick={() => hjAddHeight(nextHeight)}
                  className="px-3 py-2 rounded-lg text-sm font-bold border-2 border-dashed border-sky-300 dark:border-sky-700 text-sky-600 dark:text-sky-400 hover:bg-sky-50 dark:hover:bg-sky-900/30">
                  + {nextHeight}m
                </button>
              )}
              {!isLocked && (
                <div className="flex gap-1">
                  <input type="number" inputMode="decimal" step="0.01" placeholder="Other" value={hjStartInput}
                    onChange={e => setHjStartInput(e.target.value)} onKeyDown={e => e.key === 'Enter' && hjAddHeight(hjStartInput)}
                    className="w-20 px-2 py-2 border border-slate-300 dark:border-slate-600 rounded-lg outline-none bg-white dark:bg-slate-700 dark:text-white text-sm"/>
                  {hjStartInput && <button onClick={() => hjAddHeight(hjStartInput)} className="px-2 py-2 text-sm font-semibold text-sky-600">Add</button>}
                </div>
              )}
            </div>
          )}
        </div>

        {jumpOffGroups.length > 0 && (
          <div className="rounded-xl border border-slate-200 dark:border-slate-700 border-l-4 border-l-amber-400 bg-white/80 dark:bg-slate-800/60 px-4 py-2.5 space-y-1">
            <p className="text-sm font-semibold text-slate-800 dark:text-slate-100 flex items-center gap-2"><AlertTriangle size={15} className="text-amber-500"/> Jump-off needed</p>
            {jumpOffGroups.map((g, i) => {
              const sg = stats[g[0].student_id] || hjStats(g[0].attempts_json?.heights || {});
              const names = g.map(r => { const s = studentRoster.find(x => x.id === r.student_id); return s ? `${s.first_name} ${s.last_name}` : '?'; }).join(', ');
              const failedAt = hjHeights.find(h => parseFloat(h) > (sg.best ?? 0) && Object.values(g).every(r => ((hjMarks[r.student_id] || {})[h] || '').includes('x')));
              return <p key={i} className="text-sm text-slate-600 dark:text-slate-300"><b className="text-slate-800 dark:text-slate-100">Place {g[0].place}:</b> {names} <span className="text-slate-400">· {sg.best != null ? `${sg.best.toFixed(2)}m` : '—'}, {sg.failsAtBest}/{sg.totalFails} fails</span>{failedAt ? <span className="text-slate-400"> · jump between {sg.best?.toFixed(2)}m and {failedAt}m</span> : null}</p>;
            })}
            <p className="text-xs text-slate-400">Add the in-between height with "Other" and give each athlete one attempt. If they all clear or all fail, go again at a new height.</p>
          </div>
        )}

        {isLoading ? (
          <div className="text-center py-12"><Loader2 className="animate-spin mx-auto text-slate-400" size={28}/></div>
        ) : studentRoster.length === 0 ? (
          <p className="text-center py-12 text-slate-500 text-sm">No students qualify.</p>
        ) : (
          <div className="space-y-2">
            {ordered.map(student => {
              const st = stats[student.id];
              const c = cur(student.id);
              const isJumpOff = jumpOffIds.has(student.id);
              const canJumpOff = !!hjActive && !isLocked && jumpOffTurn(student.id);
              const canAttempt = (!!hjActive && !isLocked && stillToJump(student.id)) || canJumpOff;
              const canPass = !!hjActive && !isLocked && !c && !st.out;
              const canUndo = !!hjActive && !isLocked && !!c;
              return (
                <div key={student.id} className={`rounded-xl border px-3 py-2 md:flex md:flex-wrap md:items-center md:gap-x-4 ${isJumpOff ? 'border-slate-200 dark:border-slate-700 border-l-4 border-l-amber-400 bg-white/80 dark:bg-slate-800/60' : st.out ? 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/40 opacity-70' : canAttempt ? 'border-sky-200 dark:border-sky-800 bg-white/80 dark:bg-slate-800/60' : 'border-emerald-200 dark:border-emerald-800 bg-emerald-50/60 dark:bg-emerald-900/10'}`}>
                  <div className="flex items-center gap-3 md:flex-1 min-w-0">
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-semibold text-slate-800 dark:text-slate-100 truncate">
                        {rankMap[student.id] && <span className="mr-1.5 text-sky-600 dark:text-sky-400">#{rankMap[student.id]}</span>}
                        {student.first_name} {student.last_name}
                        {isJumpOff ? <span className="ml-2 px-1.5 py-0.5 rounded text-[10px] font-bold uppercase tracking-wide bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">Jump-off</span> : st.out && <span className="ml-2 text-xs font-bold text-red-500">OUT</span>}
                      </p>
                      <p className="text-xs text-slate-400 mt-0.5 flex items-center gap-1.5">
                        <span className={`inline-block w-2 h-2 rounded-full ${getHouseColor(student.house, houseColors)}`}/>
                        {student.house} · {student.class}
                        {fmtStats(st) && <span className="ml-1 font-mono text-emerald-600 dark:text-emerald-400">{fmtStats(st)}</span>}
                        {pointsBySid[student.id] && <span className="ml-2 inline-flex items-center gap-1 px-1.5 rounded bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-200">{pointsCell(student.id)} pts</span>}
                      </p>
                    </div>
                    {hjActive && markBoxes(student.id)}
                    {!isLocked && hjHeights.length > 0 && (
                      <button onClick={() => setHjEditing(e => e === student.id ? null : student.id)} title="Correct this athlete's marks at any height"
                        className={`p-1.5 rounded-lg transition-colors ${hjEditing === student.id ? 'bg-sky-100 text-sky-600 dark:bg-sky-900/40 dark:text-sky-300' : 'text-slate-400 hover:text-sky-500'}`}>
                        <Edit size={16}/>
                      </button>
                    )}
                    {kickButton(student.id)}
                  </div>
                  {hjActive && (!st.out || canJumpOff) && (canAttempt || canPass || canUndo) && (
                    <div className="flex gap-2 mt-2 md:mt-0 md:w-96 flex-shrink-0">
                      <button onClick={() => hjTap(student.id, 'o', canJumpOff)} disabled={!canAttempt}
                        className="flex-1 py-2.5 md:py-2 rounded-lg bg-emerald-500 hover:bg-emerald-600 disabled:opacity-30 text-white text-sm font-bold touch-manipulation">✓ Clear</button>
                      <button onClick={() => hjTap(student.id, 'x', canJumpOff)} disabled={!canAttempt}
                        className="flex-1 py-2.5 md:py-2 rounded-lg bg-red-500 hover:bg-red-600 disabled:opacity-30 text-white text-sm font-bold touch-manipulation">✗ Fail</button>
                      <button onClick={() => hjTap(student.id, '-')} disabled={!canPass}
                        className="px-3 py-2.5 md:py-2 rounded-lg border border-slate-300 dark:border-slate-600 disabled:opacity-30 text-slate-600 dark:text-slate-300 text-sm font-semibold touch-manipulation">Pass</button>
                      <button onClick={() => hjTap(student.id, 'undo')} disabled={!canUndo} title="Undo last entry at this height"
                        className="px-3 py-2.5 md:py-2 rounded-lg border border-slate-300 dark:border-slate-600 disabled:opacity-30 text-slate-600 dark:text-slate-300 text-sm font-semibold touch-manipulation">↶</button>
                    </div>
                  )}
                  {hjActive && st.out && !canJumpOff && canUndo && (
                    <button onClick={() => hjTap(student.id, 'undo')} className="mt-2 md:mt-0 text-xs font-semibold text-slate-500 underline flex-shrink-0">Undo last entry at {hjActive}m</button>
                  )}
                  {hjEditing === student.id && (
                    <div className="md:basis-full w-full mt-2 pt-2 border-t border-slate-200 dark:border-slate-700">
                      <p className="text-xs text-slate-500 dark:text-slate-400 mb-2">Correct {student.first_name}'s marks at any height. Each change saves straight away.</p>
                      <div className="flex flex-wrap items-end gap-2">
                        {hjHeights.map(h => (
                          <label key={h} className="flex flex-col items-center gap-1 text-xs font-mono text-slate-500 dark:text-slate-400">
                            {h}m
                            <select value={(hjMarks[student.id] || {})[h] || ''} onChange={e => hjSetMark(student.id, h, e.target.value)}
                              className="px-2 py-1.5 border border-slate-300 dark:border-slate-600 rounded-lg bg-white dark:bg-slate-700 dark:text-white text-sm font-sans outline-none focus:ring-2 focus:ring-sky-400">
                              {[['', '—'], ['o', '✓'], ['xo', '✗ ✓'], ['xxo', '✗ ✗ ✓'], ['x', '✗'], ['xx', '✗ ✗'], ['xxx', '✗ ✗ ✗'], ['-', 'Pass']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                            </select>
                          </label>
                        ))}
                        <button onClick={() => { hjClearAll(student.id); }} className="px-3 py-1.5 rounded-lg text-sm font-semibold text-red-500 border border-red-200 dark:border-red-800 hover:bg-red-50 dark:hover:bg-red-900/20">Clear all</button>
                        <button onClick={() => setHjEditing(null)} className="px-3 py-1.5 rounded-lg text-sm font-semibold bg-sky-500 hover:bg-sky-600 text-white">Done</button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {ranked.length > 0 && (
          <div className="bg-white/60 dark:bg-slate-800/60 border border-white/80 dark:border-slate-700 rounded-xl p-3">
            <p className="text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider mb-2">Standings (count-back: fails at best height, then total fails)</p>
            <div className="space-y-1">
              {ranked.map(s => (
                <div key={s.id} className="flex items-center gap-2 text-sm">
                  <span className="w-7 font-bold text-sky-600 dark:text-sky-400">#{rankMap[s.id]}</span>
                  <span className="flex-1 truncate text-slate-700 dark:text-slate-200">{s.first_name} {s.last_name} <span className="text-xs text-slate-400">{s.house}</span></span>
                  <span className="font-mono text-xs text-slate-500 dark:text-slate-400">{fmtStats(stats[s.id])}</span>
                  <span className="w-12 text-right text-xs text-slate-400">{pointsCell(s.id)} pts</span>
                </div>
              ))}
            </div>
          </div>
        )}
        {pointsBar}
        {excludedBar}
      </div>
    );
  }

  // --- MULTI-ATTEMPT UI ---
  if (!isTrial && activity.attemptsEnabled) {
    const max = activity.maxAttempts || 3;
    const bests = Object.fromEntries(studentRoster.map(s => [s.id, bestFrom(attempts, s.id)]));
    const scored = studentRoster.filter(s => bests[s.id] != null)
      .sort((a, b) => attHigherIsBetter ? bests[b.id] - bests[a.id] : bests[a.id] - bests[b.id]);
    const rankMap = {};
    scored.forEach((s, i) => { const p = scored[i - 1]; rankMap[s.id] = p && bests[p.id] === bests[s.id] ? rankMap[p.id] : i + 1; });
    const rows = [...studentRoster].sort(byHouseThenName);
    const focusCell = (n, idx) => { const s = rows[idx]; if (s) document.getElementById(`att-${n}-${s.id}`)?.focus(); };

    return (
      <div className="space-y-3 relative">
        {flagModal}
        {kickModal}
        <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-700 pb-3 gap-3 flex-wrap">
          <div className="flex items-center gap-3">
            <Button onClick={handleClose} variant="secondary" className="!px-3 !py-2"><ArrowLeft size={18}/></Button>
            <div>
              <h2 className="text-xl font-bold text-slate-900 dark:text-white">{activity.name}</h2>
              <p className="text-sm text-slate-500 dark:text-slate-400">{activity.ageGroup} {activity.gender} · best of {max} · {attUnit}
                {currentRecord && <span className="ml-2 text-amber-600 dark:text-amber-400">Record {currentRecord.record_value}{attUnit}{currentRecord.record_holder ? ` (${currentRecord.record_holder})` : ''}</span>}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <span className="text-xs text-slate-400 hidden sm:inline">Type a distance or <b>F</b> for a foul · Enter moves down</span>
            {isLocked && <span className="text-xs text-amber-600 dark:text-amber-400 flex items-center gap-1"><Lock size={11}/> Event locked by organiser</span>}
            {flagButton}
            {lastSavedTime && attFailed.size === 0 && <span className="text-xs text-emerald-600 dark:text-emerald-400 flex items-center gap-1"><CheckCircle2 size={11}/> Saved {lastSavedTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>}
            {attFailed.size > 0 && <span className="text-xs font-bold text-red-600 flex items-center gap-1"><AlertTriangle size={12}/> {attFailed.size} not saved</span>}
          </div>
        </div>

        {isLoading ? (
          <div className="text-center py-12"><Loader2 className="animate-spin mx-auto text-slate-400" size={28}/></div>
        ) : studentRoster.length === 0 ? (
          <p className="text-center py-12 text-slate-500 text-sm">No students qualify.</p>
        ) : (
          <Card className="!p-0 overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm text-left">
                <thead className="bg-slate-100 dark:bg-slate-700/60 text-slate-600 dark:text-slate-300 border-b border-slate-200 dark:border-slate-600">
                  <tr>
                    <th className="px-3 py-2 font-semibold w-10 text-center">#</th>
                    <th className="px-3 py-2 font-semibold">Athlete</th>
                    <th className="px-3 py-2 font-semibold text-center text-xs text-slate-400">Trial</th>
                    {Array.from({ length: max }, (_, i) => <th key={i} className="px-2 py-2 font-semibold text-center w-24">Attempt {i + 1}</th>)}
                    <th className="px-3 py-2 font-semibold text-center w-20 text-emerald-600 dark:text-emerald-400">Best</th>
                    <th className="px-3 py-2 font-semibold text-center w-14" title="House points from the saved results">Pts</th>
                    <th className="px-2 py-2 w-10"></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-700">
                  {rows.map((student, idx) => (
                    <React.Fragment key={student.id}>
                    {(idx === 0 || rows[idx - 1].house !== student.house) && (
                      <tr className="bg-slate-100/80 dark:bg-slate-700/40">
                        <td colSpan={max + 6} className="px-3 py-1 font-bold text-slate-700 dark:text-slate-300 text-xs uppercase tracking-wider">
                          <span className={`inline-block w-2 h-2 rounded-full mr-2 ${getHouseColor(student.house, houseColors)}`}/>{student.house || 'Unassigned'}
                        </td>
                      </tr>
                    )}
                    <tr className="hover:bg-slate-50 dark:hover:bg-slate-700/30">
                      <td className="px-3 py-1.5 text-center font-bold text-sky-600 dark:text-sky-400">{rankMap[student.id] ?? ''}</td>
                      <td className="px-3 py-1.5">
                        <p className="font-semibold text-slate-900 dark:text-white whitespace-nowrap">{student.last_name}, {student.first_name}</p>
                        <p className="text-xs text-slate-400 flex items-center gap-1.5 whitespace-nowrap">
                          <span className={`inline-block w-2 h-2 rounded-full ${getHouseColor(student.house, houseColors)}`}/>{student.house} · {student.class}
                        </p>
                      </td>
                      <td className="px-3 py-1.5 text-center font-mono text-xs text-slate-400">{student.best_trial_score ?? '—'}</td>
                      {Array.from({ length: max }, (_, i) => {
                        const n = i + 1;
                        const key = attKey(n, student.id);
                        const a = attempts[key];
                        const shown = attDrafts[key] ?? attText(a);
                        const isBest = a && !a.isFoul && bests[student.id] != null && parseFloat(a.value) === bests[student.id];
                        const failed = attFailed.has(key);
                        return (
                          <td key={n} className="px-2 py-1.5 text-center">
                            <input id={`att-${n}-${student.id}`} type="text" inputMode="decimal" autoComplete="off" disabled={isLocked}
                              value={shown} placeholder="—"
                              onChange={e => setAttDrafts(d => ({ ...d, [key]: e.target.value }))}
                              onBlur={() => commitAttempt(student.id, n)}
                              onKeyDown={e => {
                                if (e.key === 'Enter' || e.key === 'ArrowDown') {
                                  e.preventDefault();
                                  // Moving focus saves via onBlur; on the last row just leave the box
                                  if (idx + 1 < rows.length) focusCell(n, idx + 1); else e.currentTarget.blur();
                                }
                                else if (e.key === 'ArrowUp') { e.preventDefault(); focusCell(n, idx - 1); }
                              }}
                              className={`w-20 px-2 py-1.5 border rounded-lg text-center font-mono text-sm outline-none focus:ring-2 focus:ring-sky-400 ${failed ? 'border-red-400 bg-red-50 text-red-700' : a?.isFoul ? 'border-red-200 bg-red-50 text-red-500 font-bold dark:bg-red-900/20 dark:border-red-800' : isBest ? 'border-emerald-400 bg-emerald-50 text-emerald-700 font-bold dark:bg-emerald-900/20 dark:text-emerald-300' : 'border-slate-200 bg-slate-50 dark:bg-slate-700 dark:text-white dark:border-slate-600'}`}/>
                          </td>
                        );
                      })}
                      <td className="px-3 py-1.5 text-center font-mono font-bold text-emerald-600 dark:text-emerald-400">{bests[student.id] ?? <span className="text-slate-300 font-normal">—</span>}</td>
                      <td className="px-3 py-1.5 text-center">{pointsCell(student.id)}</td>
                      <td className="px-2 py-1.5 text-center">{kickButton(student.id)}</td>
                    </tr>
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>
            {excludedBar}
          </Card>
        )}
        {pointsBar}
      </div>
    );
  }
  // --- END MULTI-ATTEMPT UI ---
  const headerTitle = isTrial ? `${activity.trialData.name} - ${activity.filters.customActivityName}` : activity.name;
  const heatsEnabled = heatSize !== 'All';
  let subtitle = isTrial
    ? [activity.filters.ageGroup !== 'All' && activity.filters.ageGroup, activity.filters.className.trim() && `Class ${activity.filters.className}`, activity.filters.house !== 'All' && `House: ${activity.filters.house}`, activity.filters.gender !== 'All' && activity.filters.gender].filter(Boolean).join(' • ') + ' • PE Assessment'
    : `${activity.ageGroup} ${activity.gender} • ${activity.type.toUpperCase()}`;


  return (
    <div className="space-y-6 relative">
      <ConfirmModal
        isOpen={showUnsavedWarning}
        title="Unsaved Scores"
        message="You have scores that haven't been saved yet. Leave anyway?"
        confirmText="Leave"
        onConfirm={confirmClose}
        onCancel={() => setShowUnsavedWarning(false)}
      />
      {kickModal}

      <div className="flex flex-col sm:flex-row sm:items-center justify-between border-b border-slate-200 pb-4 gap-4">
        <div className="flex items-center gap-4">
          <Button onClick={handleClose} variant="secondary" className="!px-3 !py-2"><ArrowLeft size={18}/></Button>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-xl font-bold text-slate-900 dark:text-white">{headerTitle}</h2>
              <span className={`px-2 py-0.5 rounded text-xs font-bold uppercase tracking-wider ${!isTrial ? 'bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300' : 'bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-300'}`}>{!isTrial ? 'Live Event' : 'Trial Data'}</span>
            </div>
            <div className="text-sm font-semibold mt-1 text-slate-600 dark:text-slate-400 flex items-center gap-2 flex-wrap">
              {subtitle}
              {!isTrial && (
                isEditingRecord ? (
                  <span className="flex items-center gap-2 bg-amber-50 dark:bg-amber-900/30 px-2 py-1 rounded border border-amber-200 dark:border-amber-700">
                    <input type="number" step="0.01" value={editableRecord.value} onChange={e => setEditableRecord({...editableRecord, value: e.target.value})} className="w-16 px-1 py-0.5 text-xs outline-none border border-amber-300 rounded bg-white dark:bg-slate-700 dark:text-white" placeholder="Val"/>
                    <input type="text"   value={editableRecord.holder} onChange={e => setEditableRecord({...editableRecord, holder: e.target.value})} className="w-32 px-1 py-0.5 text-xs outline-none border border-amber-300 rounded bg-white dark:bg-slate-700 dark:text-white" placeholder="Name"/>
                    <button onClick={handleManualRecordUpdate} className="text-emerald-600 hover:text-emerald-800"><CheckCircle2 size={14}/></button>
                    <button onClick={() => setIsEditingRecord(false)} className="text-red-500 hover:text-red-700"><X size={14}/></button>
                  </span>
                ) : currentRecord ? (
                  <span className="text-amber-600 dark:text-amber-400 font-bold bg-amber-50 dark:bg-amber-900/30 px-2 py-0.5 rounded border border-amber-200 dark:border-amber-700 shadow-sm flex items-center gap-2 group/rec">
                    <span>🏆 Record: {isMinSec ? (() => { const v = parseFloat(currentRecord.record_value), m = Math.floor(v); return `${m}:${((v - m) * 100).toFixed(2).padStart(5, '0')}`; })() : `${currentRecord.record_value}${isTrack ? 's' : 'm'}`}{currentRecord.record_holder ? ` (${currentRecord.record_holder})` : ''}</span>
                    <button onClick={() => { setEditableRecord({ value: currentRecord.record_value, holder: currentRecord.record_holder }); setIsEditingRecord(true); }} className="opacity-0 group-hover/rec:opacity-100 transition-opacity text-amber-500 hover:text-amber-700"><Edit size={12}/></button>
                  </span>
                ) : (
                  <span className="text-slate-400 dark:text-slate-500 font-bold bg-slate-50 dark:bg-slate-700 px-2 py-0.5 rounded border border-slate-200 dark:border-slate-600 shadow-sm flex items-center gap-2 group/rec">
                    <span>No Record Set</span>
                    <button onClick={() => { setEditableRecord({ value: '', holder: '' }); setIsEditingRecord(true); }} className="opacity-0 group-hover/rec:opacity-100 transition-opacity text-slate-400 hover:text-slate-600"><Edit size={12}/></button>
                  </span>
                )
              )}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2 flex-wrap justify-end">
          {/* Flag issue button */}
          {!isTrial && (
            <button onClick={() => setShowFlagModal(true)} className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-semibold text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/30 hover:bg-amber-100 dark:hover:bg-amber-900/50 border border-amber-200 dark:border-amber-700 transition-colors">
              <AlertCircle size={15}/> Flag Issue
            </button>
          )}
          {/* Heat toggle — sprints only */}
          {isTrack && <div className={`flex items-center gap-1 rounded-xl border transition-colors ${heatsEnabled ? 'bg-sky-50 dark:bg-sky-900/30 border-sky-200 dark:border-sky-700' : 'bg-slate-100 dark:bg-slate-700 border-slate-200 dark:border-slate-600'}`}>
            <button
              onClick={() => changeHeatSize(heatsEnabled ? 'All' : (studentRoster.some(s => s.selection_heat) ? 'planned' : '4'))}
              className={`flex items-center gap-1.5 px-3 py-2 rounded-l-xl text-sm font-semibold transition-colors ${heatsEnabled ? 'text-sky-700 dark:text-sky-300' : 'text-slate-500 dark:text-slate-400'}`}
              title={heatsEnabled ? 'Disable heats' : 'Split into heats'}
            >
              <div className={`w-8 h-4 rounded-full transition-colors relative flex-shrink-0 ${heatsEnabled ? 'bg-sky-500' : 'bg-slate-300 dark:bg-slate-500'}`}>
                <div className={`absolute top-0.5 w-3 h-3 bg-white rounded-full shadow transition-all ${heatsEnabled ? 'left-4' : 'left-0.5'}`}/>
              </div>
              <span className="hidden sm:inline whitespace-nowrap">Heats</span>
            </button>
            {heatsEnabled && (
              <div className="flex items-center border-l border-sky-200 dark:border-sky-700 px-2">
                {studentRoster.some(s => s.selection_heat) && (
                  <button onClick={() => changeHeatSize('planned')} title="Heats as printed on the Athletes List"
                    className={`px-2 h-7 rounded-lg text-xs font-bold transition-colors ${heatSize === 'planned' ? 'bg-sky-500 text-white' : 'text-sky-600 dark:text-sky-400 hover:bg-sky-100 dark:hover:bg-sky-800'}`}>
                    Planned
                  </button>
                )}
                {['4','6','8','10','12'].map(n => (
                  <button key={n} onClick={() => changeHeatSize(n)}
                    className={`w-7 h-7 rounded-lg text-xs font-bold transition-colors ${heatSize === n ? 'bg-sky-500 text-white' : 'text-sky-600 dark:text-sky-400 hover:bg-sky-100 dark:hover:bg-sky-800'}`}>
                    {n}
                  </button>
                ))}
              </div>
            )}
          </div>}
          <div className="flex flex-col items-end gap-1">
            {isLocked && <span className="text-xs text-amber-600 dark:text-amber-400 flex items-center gap-1"><Lock size={11}/> Event locked by organiser</span>}
            {lastSavedTime && !isDirty && !saveError && <span className="text-xs text-emerald-600 dark:text-emerald-400 flex items-center gap-1"><CheckCircle2 size={11}/> Saved {lastSavedTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>}
            {!isTrial && isDirty && !saveError && <span className="text-xs text-slate-400 flex items-center gap-1"><Loader2 size={11} className={isSaving ? 'animate-spin' : ''}/> {isSaving ? 'Saving…' : 'Autosaving…'}</span>}
            <Button onClick={handleSaveResults} variant="primary" disabled={isSaving || isLoading || studentRoster.length === 0 || isLocked}>
              {isSaving ? <><Loader2 className="animate-spin" size={18}/> Saving...</> : <><Save size={18}/> Save{heatSize !== 'All' ? ` Heat ${activeHeat}` : ''}</>}
            </Button>
          </div>
        </div>
      </div>

      {/* Persistent save-failure banner */}
      {saveError && (
        <div className="flex items-center gap-3 bg-red-50 dark:bg-red-900/30 border border-red-300 dark:border-red-700 rounded-xl px-4 py-3">
          <AlertTriangle size={20} className="text-red-600 dark:text-red-400 shrink-0"/>
          <p className="flex-1 text-sm font-semibold text-red-700 dark:text-red-300">{saveError}</p>
          <button onClick={handleSaveResults} disabled={isSaving} className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white text-sm font-bold rounded-lg transition-colors shrink-0">
            {isSaving ? 'Retrying…' : 'Retry Save'}
          </button>
        </div>
      )}

      {/* Heat navigation bar */}
      {heatSize !== 'All' && heatKeys.length > 1 && (
        <div className="flex items-center gap-3 bg-slate-50 dark:bg-slate-800 rounded-xl px-4 py-3 border border-slate-200 dark:border-slate-700">
          <button onClick={() => { if (activeHeat > 1) { if (isDirty) { setPendingHeat(activeHeat - 1); setShowUnsavedHeatModal(true); } else { setActiveHeat(h => h - 1); } } }} disabled={activeHeat <= 1}
            className="p-2.5 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-30 text-slate-600 dark:text-slate-300 transition-colors"><ChevronLeft size={20}/></button>
          <div className="flex-1 flex items-center justify-center gap-2 flex-wrap">
            {heatKeys.map(h => {
              const num = parseInt(h);
              const done = savedHeats.has(num);
              const active = activeHeat === num;
              return (
                <button key={h} onClick={() => { if (isDirty) { setPendingHeat(num); setShowUnsavedHeatModal(true); } else { setActiveHeat(num); } }}
                  className={`w-9 h-9 rounded-full text-sm font-bold transition-colors flex items-center justify-center
                    ${active ? 'bg-sky-500 text-white shadow-md' : done ? 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-400 border border-emerald-300 dark:border-emerald-700' : 'bg-white dark:bg-slate-700 text-slate-500 dark:text-slate-300 border border-slate-300 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-600'}`}>
                  {done ? '✓' : num}
                </button>
              );
            })}
          </div>
          <button onClick={() => { const next = activeHeat + 1; if (groupedRoster[next]) { if (isDirty) { setPendingHeat(next); setShowUnsavedHeatModal(true); } else { setActiveHeat(next); } } }} disabled={!groupedRoster[activeHeat + 1]}
            className="p-2.5 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-30 text-slate-600 dark:text-slate-300 transition-colors"><ChevronRight size={20}/></button>

          {/* Position-mode toggle for whole heat (only for hybrid track activities) */}
          {isHybridTrack && (
            <button
              onClick={() => toggleHeatPositionMode(activeHeat)}
              title={positionHeats.has(activeHeat) ? 'Switch back to time entry for this heat' : 'Use positions for this entire heat (no times)'}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors ${positionHeats.has(activeHeat) ? 'bg-sky-500 text-white border-sky-500' : 'border-slate-300 dark:border-slate-600 text-slate-500 dark:text-slate-400 hover:border-sky-400 hover:text-sky-600 dark:hover:text-sky-400'}`}>
              <Hash size={13}/>
              {positionHeats.has(activeHeat) ? 'Pos mode' : 'Use positions'}
            </button>
          )}

          {/* Countdown timer */}
          <div className="ml-2 flex items-center gap-2 border-l border-slate-200 pl-3">
            {timerRunning || timerSeconds > 0 ? (
              <div className={`flex items-center gap-1.5 font-mono font-bold text-lg ${timerSeconds <= 30 ? 'text-red-500' : 'text-slate-700 dark:text-slate-200'}`}>
                <Timer size={16}/>
                {Math.floor(timerSeconds/60)}:{String(timerSeconds%60).padStart(2,'0')}
                <button onClick={() => { setTimerRunning(false); setTimerSeconds(0); }} className="text-slate-400 hover:text-slate-600 ml-1"><X size={14}/></button>
              </div>
            ) : (
              <div className="flex items-center gap-1">
                <select value={timerPreset} onChange={e => setTimerPreset(parseInt(e.target.value))} className="text-xs bg-transparent outline-none text-slate-500 cursor-pointer">
                  <option value={60}>1 min</option>
                  <option value={120}>2 min</option>
                  <option value={180}>3 min</option>
                  <option value={300}>5 min</option>
                </select>
                <button onClick={() => { setTimerSeconds(timerPreset); setTimerRunning(true); }} className="flex items-center gap-1 text-xs text-slate-500 hover:text-sky-600 px-2 py-1 rounded hover:bg-sky-50 transition-colors">
                  <Timer size={14}/> Start
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Timer for non-heat mode (track events need timing even without heats) */}
      {heatSize === 'All' && isTrack && (
        <div className="flex items-center gap-3 bg-slate-50 dark:bg-slate-800 rounded-xl px-4 py-3 border border-slate-200 dark:border-slate-700">
          <Timer size={16} className="text-slate-400"/>
          <span className="text-sm font-semibold text-slate-600 dark:text-slate-300">Timer</span>
          {timerRunning || timerSeconds > 0 ? (
            <div className={`flex items-center gap-1.5 font-mono font-bold text-lg ${timerSeconds <= 30 ? 'text-red-500' : 'text-slate-700 dark:text-slate-200'}`}>
              {Math.floor(timerSeconds/60)}:{String(timerSeconds%60).padStart(2,'0')}
              <button onClick={() => { setTimerRunning(false); setTimerSeconds(0); }} className="text-slate-400 hover:text-slate-600 ml-1"><X size={14}/></button>
            </div>
          ) : (
            <div className="flex items-center gap-1">
              <select value={timerPreset} onChange={e => setTimerPreset(parseInt(e.target.value))} className="text-xs bg-transparent outline-none text-slate-500 cursor-pointer">
                <option value={60}>1 min</option>
                <option value={120}>2 min</option>
                <option value={180}>3 min</option>
                <option value={300}>5 min</option>
              </select>
              <button onClick={() => { setTimerSeconds(timerPreset); setTimerRunning(true); }} className="flex items-center gap-1 text-xs text-slate-500 hover:text-sky-600 px-2 py-1 rounded hover:bg-sky-50 transition-colors">
                <Timer size={14}/> Start
              </button>
            </div>
          )}
        </div>
      )}

      {/* All-done banner — appears once every student on the roster has a saved score */}
      {!isLoading && studentRoster.length > 0 && !isDirty && lastSavedTime && (() => {
        const scoredCount = studentRoster.filter(s => savedStudentIds.has(s.id) || scores[s.id]).length;
        const kickedCount = eventAbsentees.length;
        const total = studentRoster.length + kickedCount;
        const allDone = scoredCount + kickedCount >= total;
        if (!allDone) return null;
        return (
          <div className="flex items-center gap-4 p-4 bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-700 rounded-xl">
            <CheckCircle2 size={28} className="text-emerald-500 flex-shrink-0"/>
            <div className="flex-1">
              <p className="font-bold text-emerald-800 dark:text-emerald-200">Activity complete!</p>
              <p className="text-sm text-emerald-600 dark:text-emerald-400">All {total} students scored. You can go back to the activity list.</p>
            </div>
            <Button onClick={handleClose} variant="primary">Back to Activities</Button>
          </div>
        );
      })()}

      <Card className="!p-0 overflow-hidden relative min-h-[300px]">
        {isLoading && !isRefreshingRoster ? (
          <div className="absolute inset-0 bg-white dark:bg-slate-800 flex items-center justify-center z-20"><Loader2 className="animate-spin text-blue-600" size={32}/></div>
        ) : (
          <>
            {isRefreshingRoster && <div className="absolute inset-0 bg-white/50 dark:bg-slate-800/50 backdrop-blur-[1px] flex items-center justify-center z-20"><Loader2 className="animate-spin text-blue-600" size={32}/></div>}
            {/* ── MOBILE card layout (hidden on md+) ── */}
            <div className="md:hidden divide-y divide-slate-100 dark:divide-slate-700">
              {studentRoster.length === 0 ? (
                <p className="text-center py-12 text-slate-500 text-sm">{!isTrial ? 'No students qualify.' : 'No students found.'}</p>
              ) : (
                (heatSize !== 'All' ? [String(activeHeat)] : heatKeys).map(heatNum =>
                  groupedRoster[heatNum].map((student, index) => {
                    const vIdx = orderedStudents.findIndex(s => s.id === student.id);
                    const nextId = orderedStudents[vIdx + 1]?.id;
                    return (
                      <div key={student.id} className="flex items-center gap-3 px-4 py-3">
                        <div className="flex-1 min-w-0">
                          <p className="font-semibold text-slate-900 dark:text-white text-sm truncate">{student.first_name} {student.last_name}</p>
                          <p className="text-xs text-slate-400 dark:text-slate-500 mt-0.5 flex items-center gap-1.5">
                            <span className={`inline-block w-2 h-2 rounded-full flex-shrink-0 ${getHouseColor(student.house, houseColors)}`}/>
                            {student.house || 'Unassigned'} · {student.class}
                            {!isTrial && student.best_trial_score != null && <span className="ml-1 text-amber-600 font-mono">Trial: {student.best_trial_score}</span>}
                          </p>
                        </div>
                        <div className="flex items-center gap-2 flex-shrink-0">
                          {savedStudentIds.has(student.id) && !scores[student.id] && positionOverrides[student.id] === undefined && (
                            <CheckCircle2 size={16} className="text-emerald-500 flex-shrink-0"/>
                          )}
                          {isTrial && tScoringMode === 'best_of_n' ? (() => {
                            const atts = trialAttempts[student.id] || {};
                            const vals = Array.from({length: tNumAttempts}, (_, i) => parseFloat(atts[i+1])).filter(v => !isNaN(v) && v >= 0);
                            const best = vals.length > 0 ? Math.max(...vals) : null;
                            return (
                              <div className="flex flex-col items-end gap-1">
                                <div className="flex gap-1 flex-wrap justify-end">
                                  {Array.from({length: tNumAttempts}, (_, i) => {
                                    const v = atts[i+1] !== undefined ? String(atts[i+1]) : '';
                                    const isBest = best !== null && parseFloat(v) === best && v !== '';
                                    return (
                                      <div key={i} className="flex flex-col items-center">
                                        <span className="text-[9px] text-slate-400">A{i+1}</span>
                                        <input type="number" step="0.01" value={v} placeholder="—"
                                          onChange={e => {
                                            const updated = { ...atts, [i+1]: e.target.value };
                                            setTrialAttempts(prev => ({ ...prev, [student.id]: updated }));
                                            const nv = Array.from({length: tNumAttempts}, (_, j) => parseFloat(updated[j+1])).filter(n => !isNaN(n) && n >= 0);
                                            const nb = nv.length > 0 ? Math.max(...nv) : null;
                                            setScores(prev => nb !== null ? { ...prev, [student.id]: nb } : (({ [student.id]: _, ...rest }) => rest)(prev));
                                            setIsDirty(true);
                                          }}
                                          className={`w-16 px-1.5 py-2 border rounded-lg text-right font-mono text-xs outline-none touch-manipulation [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none ${isBest ? 'border-emerald-400 bg-emerald-50 font-bold text-emerald-700' : 'border-slate-200 bg-slate-50 dark:bg-slate-700 dark:text-white dark:border-slate-600'}`}
                                        />
                                      </div>
                                    );
                                  })}
                                </div>
                                {best !== null && <span className="text-xs font-bold text-emerald-600">Best: {best}</span>}
                              </div>
                            );
                          })() : isTrial && tScoringMode === 'heights' ? (() => {
                            const hr = heightResults[student.id] || {};
                            const cleared = tHeights.filter(h => hr[h] === 'o');
                            const highest = cleared.length > 0 ? Math.max(...cleared.map(parseFloat)) : null;
                            return (
                              <div className="flex flex-col gap-1 items-end">
                                {tHeights.map(h => {
                                  const status = hr[h] || '-';
                                  return (
                                    <div key={h} className="flex items-center gap-1">
                                      <span className="text-[10px] text-slate-400 w-10 text-right font-mono">{h}m</span>
                                      {['o','x','-'].map(btn => (
                                        <button key={btn} onClick={() => {
                                          const updated = { ...hr, [h]: btn };
                                          setHeightResults(prev => ({ ...prev, [student.id]: updated }));
                                          const cls = tHeights.filter(ht => updated[ht] === 'o');
                                          const hi = cls.length > 0 ? Math.max(...cls.map(parseFloat)) : null;
                                          const hasAttempt = Object.values(updated).some(v => v !== '-');
                                          setScores(prev => hi !== null ? { ...prev, [student.id]: hi } : hasAttempt ? { ...prev, [student.id]: 0 } : (({ [student.id]: _, ...rest }) => rest)(prev));
                                          setIsDirty(true);
                                        }}
                                          className={`px-2 py-1 rounded text-xs font-bold touch-manipulation ${status === btn ? (btn === 'o' ? 'bg-emerald-500 text-white' : btn === 'x' ? 'bg-red-500 text-white' : 'bg-slate-500 text-white') : 'bg-slate-100 dark:bg-slate-700 text-slate-500'}`}>
                                          {btn === 'o' ? '✓' : btn === 'x' ? '✗' : '—'}
                                        </button>
                                      ))}
                                    </div>
                                  );
                                })}
                                {highest !== null && <span className="text-xs font-bold text-emerald-600">{highest}m</span>}
                              </div>
                            );
                          })() : isPlacingMode || positionOverrides[student.id] !== undefined ? (
                            renderPositionOnly(student, 'sm')
                          ) : (
                            <div className="flex items-center gap-1">
                              {isTimedRace && renderRankSelect(student, 'sm')}
                              <input
                                id={`score-input-${student.id}`} type="number" inputMode="decimal" step="any"
                                value={scores[student.id] || ''} placeholder="0.00"
                                onChange={(e) => handleScoreChange(student.id, e.target.value)}
                                onKeyDown={(e) => handleKeyDown(e, nextId)}
                                className={`w-24 px-3 py-3 border rounded-xl focus:ring-2 focus:ring-sky-400 outline-none text-right font-mono text-base dark:text-white focus:bg-white dark:focus:bg-slate-600 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none ${adjustedIds.has(student.id) ? 'border-amber-300 bg-amber-50 dark:bg-amber-900/20 dark:border-amber-700' : 'border-slate-200 dark:border-slate-600 bg-slate-50 dark:bg-slate-700'}`}
                              />
                              <span className="text-xs text-slate-400 font-medium">{adjustedIds.has(student.id) ? <span className="text-amber-600 font-bold">adj</span> : unitLabel}</span>
                              {isHybridTrack && (
                                <button onClick={() => togglePositionMode(student.id)} title="No time — enter position instead"
                                  className="p-1.5 rounded-lg text-slate-300 hover:text-sky-500 hover:bg-sky-50 dark:hover:bg-sky-900/20 transition-colors touch-manipulation" >
                                  <Hash size={14}/>
                                </button>
                              )}
                            </div>
                          )}
                          {!isTrial && (
                            <button onClick={() => setModalConfig({ isOpen: true, type: 'kick', payload: student.id })}
                              className="p-1.5 text-slate-300 hover:text-red-500 transition-colors touch-manipulation">
                              <UserMinus size={16}/>
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })
                )
              )}
            </div>

            {/* ── DESKTOP table layout (hidden on mobile) ── */}
            <div className="hidden md:block overflow-x-auto overflow-y-auto max-h-[calc(100vh-280px)]">
              <table className="w-full text-sm text-left">
                {/* Opaque and above the frozen name column, so scrolled rows never cover the headings */}
                <thead className="bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 border-b border-slate-200 dark:border-slate-600 sticky top-0 z-30">
                  <tr>
                    {heatSize !== 'All' && <th className="px-3 py-1.5 font-semibold w-16 text-center sticky left-0 bg-slate-100 dark:bg-slate-700 z-20">Heat</th>}
                    <SortableHeader label="Student Name" sortKey="last_name" sortConfig={sortConfig} onSort={requestSort} className="sticky left-0 bg-slate-100 dark:bg-slate-700 z-20"/>
                    <SortableHeader label="Class" sortKey="class" sortConfig={sortConfig} onSort={requestSort}/>
                    {isTrial && <SortableHeader label="Age Group" sortKey="age_group" sortConfig={sortConfig} onSort={requestSort}/>}
                    <SortableHeader label="House" sortKey="house" sortConfig={sortConfig} onSort={requestSort}/>
                    {!isTrial && <th className="px-3 py-1.5 font-semibold text-center text-slate-400 text-xs">Trial Score</th>}
                    {isTrial && tScoringMode === 'best_of_n' ? (
                      <>
                        {Array.from({length: tNumAttempts}, (_, i) => (
                          <th key={i} className="px-3 py-3 font-semibold text-center w-24 text-slate-600 dark:text-slate-300">A{i+1} <span className="text-slate-400 font-normal text-xs">({unitLabel})</span></th>
                        ))}
                        <th className="px-3 py-3 font-semibold text-center w-24 text-emerald-600 dark:text-emerald-400">Best</th>
                      </>
                    ) : isTrial && tScoringMode === 'heights' ? (
                      <>
                        {tHeights.map(h => (
                          <th key={h} className="px-3 py-3 font-semibold text-center w-20 text-slate-600 dark:text-slate-300 font-mono">{h}m</th>
                        ))}
                        <th className="px-3 py-3 font-semibold text-center w-24 text-emerald-600 dark:text-emerald-400">Best</th>
                        <th className="px-3 py-3 font-semibold text-center w-28 text-amber-600 dark:text-amber-400">Jump-off</th>
                      </>
                    ) : (
                      <th className="px-3 py-1.5 font-semibold w-48 text-right">{isTimedRace ? `Position · Time (${unitLabel})` : `Result (${unitLabel})`}</th>
                    )}
                    {!isTrial && <th className="px-3 py-1.5 font-semibold text-center w-14" title="House points from the saved results">Pts</th>}
                    {!isTrial && <th className="px-3 py-1.5 w-12"></th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-700">
                  {studentRoster.length === 0 ? (
                    <tr><td colSpan={10} className="text-center py-12 text-slate-500">{!isTrial ? 'No students qualify. Ensure trial data exists for this age group and activity name.' : 'No students found matching this criteria.'}</td></tr>
                  ) : (
                    (heatSize !== 'All' ? [String(activeHeat)] : heatKeys).map(heatNum => (
                      <React.Fragment key={`heat-${heatNum}`}>
                        {groupedRoster[heatNum].map((student, index) => {
                          const vIdx = orderedStudents.findIndex(s => s.id === student.id);
                          const nextId = orderedStudents[vIdx + 1]?.id;
                          let showSep = false, sepLabel = '';
                          if (heatSize === 'All' && index > 0 && !['last_name','first_name'].includes(sortConfig.key)) {
                            const prev = groupedRoster[heatNum][index - 1];
                            if (student[sortConfig.key] !== prev[sortConfig.key]) { showSep = true; sepLabel = student[sortConfig.key]; }
                          }
                          if (heatSize === 'All' && index === 0 && !['last_name','first_name'].includes(sortConfig.key)) { showSep = true; sepLabel = student[sortConfig.key]; }
                          return (
                            <React.Fragment key={student.id}>
                              {showSep && <tr className="bg-slate-100/80 dark:bg-slate-700/40"><td colSpan={10} className="px-4 py-1.5 font-bold text-slate-700 dark:text-slate-300 text-xs uppercase tracking-wider border-y border-slate-200 dark:border-slate-600">{sortConfig.key.replace('_',' ')}: {sepLabel || 'Unassigned'}</td></tr>}
                              <tr className="hover:bg-slate-50 dark:hover:bg-slate-700/30 transition-colors group/row">
                                {heatSize !== 'All' && (
                                  <td className="px-3 py-1 align-middle border-r border-slate-100 dark:border-slate-700">
                                    <div className="flex flex-col items-center justify-center">
                                      <button onClick={() => moveStudentHeat(student.id, -1)} className="text-slate-300 hover:text-blue-600 p-0.5"><ChevronUp size={16}/></button>
                                      <span className="font-bold text-slate-500 text-xs">{manualHeats[student.id] || 1}</span>
                                      <button onClick={() => moveStudentHeat(student.id,  1)} className="text-slate-300 hover:text-blue-600 p-0.5"><ChevronDown size={16}/></button>
                                    </div>
                                  </td>
                                )}
                                <td className="px-3 py-1.5 font-medium text-slate-900 dark:text-white sticky left-0 bg-white dark:bg-slate-800 z-10 shadow-[2px_0_4px_-2px_rgba(0,0,0,0.1)]">{student.last_name}, {student.first_name}</td>
                                <td className="px-3 py-1.5 text-slate-700 dark:text-slate-300 font-medium">{student.class}</td>
                                {isTrial && <td className="px-3 py-1.5 text-slate-600 dark:text-slate-400 text-sm">{student.age_group}</td>}
                                <td className="px-3 py-1.5 text-slate-500 dark:text-slate-400"><span className={`inline-block w-2 h-2 rounded-full mr-2 ${getHouseColor(student.house, houseColors)}`}></span>{student.house || 'Unassigned'}</td>
                                {!isTrial && <td className="px-3 py-1.5 text-center text-slate-400 font-mono text-xs">{student.best_trial_score ?? '--'}</td>}
                                {isTrial && tScoringMode === 'best_of_n' ? (() => {
                                    const atts = trialAttempts[student.id] || {};
                                    const vals = Array.from({length: tNumAttempts}, (_, i) => parseFloat(atts[i+1])).filter(v => !isNaN(v) && v >= 0);
                                    const best = vals.length > 0 ? Math.max(...vals) : null;
                                    return (
                                      <>
                                        {Array.from({length: tNumAttempts}, (_, i) => {
                                          const v = atts[i+1] !== undefined ? String(atts[i+1]) : '';
                                          const isBest = best !== null && parseFloat(v) === best && v !== '';
                                          return (
                                            <td key={i} className="px-3 py-3 text-center">
                                              <input id={`trial-att-${student.id}-${i+1}`} type="number" step="0.01" value={v} placeholder="—"
                                                onChange={e => {
                                                  const updated = { ...atts, [i+1]: e.target.value };
                                                  setTrialAttempts(prev => ({ ...prev, [student.id]: updated }));
                                                  const newVals = Array.from({length: tNumAttempts}, (_, j) => parseFloat(updated[j+1])).filter(n => !isNaN(n) && n >= 0);
                                                  const newBest = newVals.length > 0 ? Math.max(...newVals) : null;
                                                  setScores(prev => newBest !== null ? { ...prev, [student.id]: newBest } : (({ [student.id]: _, ...rest }) => rest)(prev));
                                                  setIsDirty(true);
                                                }}
                                                onKeyDown={e => {
                                                  if (e.key !== 'Enter') return;
                                                  e.preventDefault();
                                                  // Move to next attempt in same student, or first attempt of next student
                                                  const nextAttId = i + 1 < tNumAttempts
                                                    ? `trial-att-${student.id}-${i+2}`
                                                    : `trial-att-${nextId}-1`;
                                                  document.getElementById(nextAttId)?.focus();
                                                }}
                                                className={`w-20 px-2 py-2 border rounded-lg text-center font-mono text-sm outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none ${isBest ? 'border-emerald-400 bg-emerald-50 dark:bg-emerald-900/20 ring-2 ring-emerald-300 font-bold text-emerald-700 dark:text-emerald-300' : 'border-slate-200 dark:border-slate-600 bg-slate-50 dark:bg-slate-700 dark:text-white'}`}
                                              />
                                            </td>
                                          );
                                        })}
                                        <td className="px-3 py-3 text-center font-bold text-emerald-600 dark:text-emerald-400 font-mono">
                                          {best !== null ? best : <span className="text-slate-300 font-normal">—</span>}
                                        </td>
                                      </>
                                    );
                                  })() : isTrial && tScoringMode === 'heights' ? (() => {
                                    const hr = heightResults[student.id] || {};
                                    const cleared = tHeights.filter(h => hr[h] === 'o');
                                    const highest = cleared.length > 0 ? Math.max(...cleared.map(parseFloat)) : null;
                                    return (
                                      <>
                                        {tHeights.map(h => {
                                          const status = hr[h] || '-';
                                          return (
                                            <td key={h} className="px-3 py-3 text-center">
                                              <div className="flex gap-1 justify-center">
                                                {['o','x','-'].map(btn => (
                                                  <button key={btn} onClick={() => {
                                                    const updated = { ...hr, [h]: btn };
                                                    setHeightResults(prev => ({ ...prev, [student.id]: updated }));
                                                    const cls = tHeights.filter(ht => updated[ht] === 'o');
                                                    const hi = cls.length > 0 ? Math.max(...cls.map(parseFloat)) : null;
                                                    const hasAttempt = Object.values(updated).some(v => v !== '-');
                                                    setScores(prev => hi !== null ? { ...prev, [student.id]: hi } : hasAttempt ? { ...prev, [student.id]: 0 } : (({ [student.id]: _, ...rest }) => rest)(prev));
                                                    setIsDirty(true);
                                                  }}
                                                    className={`w-8 h-8 rounded-lg text-sm font-bold transition-colors touch-manipulation ${status === btn ? (btn === 'o' ? 'bg-emerald-500 text-white shadow-sm' : btn === 'x' ? 'bg-red-500 text-white shadow-sm' : 'bg-slate-500 text-white') : 'bg-slate-100 dark:bg-slate-700 text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-600'}`}>
                                                    {btn === 'o' ? '✓' : btn === 'x' ? '✗' : '—'}
                                                  </button>
                                                ))}
                                              </div>
                                            </td>
                                          );
                                        })}
                                        <td className="px-3 py-3 text-center font-bold text-emerald-600 dark:text-emerald-400 font-mono">
                                          {highest !== null ? `${highest}m` : <span className="text-slate-300 font-normal">—</span>}
                                        </td>
                                        <td className="px-3 py-3 text-center">
                                          <input type="number" step="0.01" placeholder="—"
                                            value={jumpOffScores[student.id] || ''}
                                            onChange={e => {
                                              setJumpOffScores(prev => ({ ...prev, [student.id]: e.target.value }));
                                              const v = parseFloat(e.target.value);
                                              if (!isNaN(v) && v >= 0) { setScores(prev => ({ ...prev, [student.id]: v })); setIsDirty(true); }
                                              else if (e.target.value === '') {
                                                setScores(prev => highest !== null ? { ...prev, [student.id]: highest } : (({ [student.id]: _, ...rest }) => rest)(prev));
                                                setIsDirty(true);
                                              }
                                            }}
                                            className={`w-20 px-2 py-2 border rounded-lg text-center font-mono text-sm outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none ${jumpOffScores[student.id] ? 'border-amber-400 bg-amber-50 dark:bg-amber-900/20 text-amber-700 dark:text-amber-300 font-bold' : 'border-slate-200 dark:border-slate-600 bg-slate-50 dark:bg-slate-700 dark:text-white'}`}
                                          />
                                        </td>
                                      </>
                                    );
                                  })() : null}
                                {(!isTrial || tScoringMode === 'standard') && <td className="px-3 py-1.5 text-right">
                                  {isPlacingMode || positionOverrides[student.id] !== undefined ? (
                                    renderPositionOnly(student)
                                  ) : (
                                    <div className="flex items-center justify-end gap-2">
                                      {savedStudentIds.has(student.id) && positionOverrides[student.id] === undefined && (
                                        <CheckCircle2 size={15} className="text-emerald-500 flex-shrink-0"/>
                                      )}
                                      {isTimedRace && renderRankSelect(student)}
                                      <input
                                        id={`score-input-${student.id}`} type="number" inputMode="decimal" step="any"
                                        value={scores[student.id] || ''} placeholder="0.00"
                                        onChange={(e) => handleScoreChange(student.id, e.target.value)}
                                        onKeyDown={(e) => handleKeyDown(e, nextId)}
                                        className={`w-28 px-3 py-2 border rounded-xl focus:ring-2 focus:ring-sky-400 outline-none text-right font-mono text-base dark:text-white focus:bg-white dark:focus:bg-slate-600 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none ${adjustedIds.has(student.id) ? 'border-amber-300 bg-amber-50 dark:bg-amber-900/20 dark:border-amber-700' : 'border-slate-200 dark:border-slate-600 bg-slate-50 dark:bg-slate-700'}`}
                                      />
                                      <span className="text-xs text-slate-400 font-medium w-8 text-left">{adjustedIds.has(student.id) ? <span className="text-amber-600 font-bold">adj</span> : unitLabel}</span>
                                      {isHybridTrack && (
                                        <button onClick={() => togglePositionMode(student.id)} title="No time — enter position instead"
                                          className="p-1.5 rounded-lg text-slate-300 hover:text-sky-500 hover:bg-sky-50 dark:hover:bg-sky-900/20 transition-colors">
                                          <Hash size={14}/>
                                        </button>
                                      )}
                                    </div>
                                  )}
                                </td>}
                                {!isTrial && <td className="px-3 py-1.5 text-center">{pointsCell(student.id)}</td>}
                                {!isTrial && (
                                  <td className="px-3 py-1.5">
                                    <button onClick={() => setModalConfig({ isOpen: true, type: 'kick', payload: student.id })} title="Mark DNS/DNF/DQ" className="text-slate-300 hover:text-red-500 transition-colors opacity-0 group-hover/row:opacity-100">
                                      <UserMinus size={18}/>
                                    </button>
                                  </td>
                                )}
                              </tr>
                            </React.Fragment>
                          );
                        })}
                      </React.Fragment>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            {excludedBar}
          </>
        )}
      </Card>
      {pointsBar}

      {/* Heights mode: jump-off section — always visible so staff can enter results any time */}
      {isTrial && tScoringMode === 'heights' && tHeights.length > 0 && (() => {
        const allHighests = studentRoster.map(s => {
          const hr = heightResults[s.id] || {};
          const cls = tHeights.filter(h => hr[h] === 'o');
          return { s, val: cls.length > 0 ? Math.max(...cls.map(parseFloat)) : null };
        }).filter(x => x.val !== null);
        const topVal = allHighests.length > 0 ? Math.max(...allHighests.map(x => x.val)) : null;
        const tied = topVal !== null ? allHighests.filter(x => x.val === topVal) : [];
        const isTied = tied.length >= 2;
        // Show all students who cleared at least one height (or all if none scored yet)
        const jumpCandidates = allHighests.length > 0 ? allHighests.map(x => x.s) : studentRoster;
        return (
          <div className={`border rounded-xl p-4 ${isTied ? 'bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-700' : 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700'}`}>
            <h4 className={`font-bold mb-1 flex items-center gap-2 ${isTied ? 'text-amber-800 dark:text-amber-200' : 'text-slate-700 dark:text-slate-300'}`}>
              <AlertCircle size={16}/>
              {isTied ? `Jump-off — ${tied.length} athletes tied at ${topVal}m` : 'Jump-off / Showdown'}
            </h4>
            <p className={`text-xs mb-3 ${isTied ? 'text-amber-600 dark:text-amber-400' : 'text-slate-400'}`}>
              {isTied ? 'Enter each tied athlete\'s jump-off result to break the tie. This overrides their main result.' : 'Enter jump-off results here if needed. Overrides the height result for final ranking.'}
            </p>
            <div className="space-y-2">
              {jumpCandidates.map(s => (
                <div key={s.id} className="flex items-center gap-3">
                  <span className="text-sm font-medium text-slate-700 dark:text-slate-300 w-44 truncate">{s.last_name}, {s.first_name}</span>
                  {topVal !== null && <span className="text-xs text-slate-400 w-16">Main: {(heightResults[s.id] ? Math.max(...tHeights.filter(h => heightResults[s.id][h] === 'o').map(parseFloat)) || '—' : '—')}m</span>}
                  <input type="number" step="0.01" placeholder="Jump-off (m)"
                    value={jumpOffScores[s.id] || ''}
                    onChange={e => {
                      setJumpOffScores(prev => ({ ...prev, [s.id]: e.target.value }));
                      const v = parseFloat(e.target.value);
                      if (!isNaN(v) && v >= 0) { setScores(prev => ({ ...prev, [s.id]: v })); setIsDirty(true); }
                      else if (e.target.value === '') {
                        // Restore to main height result
                        const hr = heightResults[s.id] || {};
                        const cls = tHeights.filter(h => hr[h] === 'o');
                        const hi = cls.length > 0 ? Math.max(...cls.map(parseFloat)) : null;
                        setScores(prev => hi !== null ? { ...prev, [s.id]: hi } : (({ [s.id]: _, ...rest }) => rest)(prev));
                      }
                    }}
                    className={`w-36 px-3 py-2 border rounded-lg text-right font-mono text-sm outline-none focus:ring-2 bg-white dark:bg-slate-700 dark:text-white [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none ${isTied ? 'border-amber-300 dark:border-amber-700 focus:ring-amber-400' : 'border-slate-300 dark:border-slate-600 focus:ring-purple-400'}`}
                  />
                  <span className="text-xs text-slate-400">m</span>
                  {jumpOffScores[s.id] && <span className="text-xs text-emerald-600 font-bold">✓ set</span>}
                </div>
              ))}
            </div>
          </div>
        );
      })()}

      {flagModal}

      {/* All-done banner */}
      {heatSize !== 'All' && savedHeats.size === heatKeys.length && heatKeys.length > 0 && (
        <div className="flex items-center gap-3 p-4 bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-700 rounded-xl">
          <CheckCircle2 size={22} className="text-emerald-600 dark:text-emerald-400 flex-shrink-0"/>
          <div>
            <p className="font-bold text-emerald-800 dark:text-emerald-200">All heats saved</p>
            <p className="text-sm text-emerald-700 dark:text-emerald-300">Results for all {heatKeys.length} heats have been recorded. You're done here.</p>
          </div>
        </div>
      )}

      {/* Sticky mobile save bar — only shown when there are unsaved changes */}
      {isDirty && (
        <div className="fixed bottom-0 left-0 right-0 bg-white dark:bg-slate-900 border-t-2 border-sky-400 dark:border-sky-600 px-4 py-3 flex items-center justify-between z-30 shadow-2xl">
          <div className="text-sm text-slate-600 dark:text-slate-300">
            <p className="font-bold text-sky-700 dark:text-sky-300">{Object.values(scores).filter(v => v !== '' && v != null).length} score{Object.values(scores).filter(v => v !== '' && v != null).length !== 1 ? 's' : ''} unsaved</p>
            {lastSavedTime && <p className="text-xs text-slate-400">Last saved {lastSavedTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</p>}
          </div>
          <div className="flex flex-col items-end gap-1">
            {isLocked && <span className="text-xs text-amber-600 dark:text-amber-400 flex items-center gap-1"><Lock size={11}/> Locked by organiser</span>}
            <Button onClick={handleSaveResults} variant="primary" disabled={isSaving || isLoading || studentRoster.length === 0 || isLocked} className="!py-2.5 !px-5">
              {isSaving ? <><Loader2 className="animate-spin" size={18}/> Saving...</> : <><Save size={18}/> {heatSize !== 'All' ? `Save Heat ${activeHeat}` : 'Save All'}</>}
            </Button>
          </div>
        </div>
      )}
      {/* Bottom padding so sticky bar doesn't overlap content on mobile */}
      <div className="h-20 md:hidden"/>
    </div>
  );
};

// ==========================================
// 12. PARENT LIVE PORTAL
// FIX: Border-left color now uses getHouseColorHex() — Tailwind class strings
//      cannot be used as inline CSS values.
// FIX: Uses shared calculateStandings() instead of duplicate logic.
// ==========================================

const ParentPortal = ({ onNavigate }) => {
  const [accessCode, setAccessCode]           = useState('');
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [recordsBoardEnabled, setRecordsBoardEnabled] = useState(false);
  const [activeEvent, setActiveEvent]         = useState(null);
  const [activeTab, setActiveTab]             = useState('standings');
  const [standings, setStandings]             = useState([]);
  const [recentResults, setRecentResults]     = useState([]);
  const [houseColors, setHouseColors]         = useState({});
  const [isLoading, setIsLoading]             = useState(false);
  const [errorMsg, setErrorMsg]               = useState('');

  // Child lookup state
  const [childSearch, setChildSearch]         = useState('');
  const [childResults, setChildResults]       = useState(null);
  const [isSearching, setIsSearching]         = useState(false);
  const [searchError, setSearchError]         = useState('');

  const handleVerifyCode = async (e) => {
    e.preventDefault(); setIsLoading(true); setErrorMsg('');
    try {
      const { data: rows, error } = await supabase.rpc('get_parent_portal_event', { p_access_code: accessCode.toUpperCase() });
      if (error) throw new Error(error.message);
      // RPC returns either a single JSON object or an array with one element
      const row = Array.isArray(rows) ? rows[0] : rows;
      if (!row || (!row.id && !row.event_id)) throw new Error('Invalid code or event is not active.');
      // Set session config so RLS policies can scope anon queries to this event only
      await supabase.rpc('set_config', { setting: 'app.parent_access_code', value: accessCode.toUpperCase(), is_local: true });
      // Reconstruct the event shape — RPC returns either {id, name, ...} or {event_id, event_name, ...}
      const eventObj = {
        id:                row.event_id  || row.id,
        name:              row.event_name || row.name,
        event_date:        row.event_date,
        school_id:         row.school_id,
        is_active:         true,
        parent_access_code: accessCode.toUpperCase(),
      };
      const [{ data: hcData }, { data: schoolData }] = await Promise.all([
        supabase.from('school_houses').select('*').eq('school_id', row.school_id),
        supabase.from('schools').select('records_public').eq('id', row.school_id).maybeSingle(),
      ]);
      const map = {};
      (hcData || []).forEach(h => { map[h.house_name] = h.house_color; });
      setHouseColors(map);
      setRecordsBoardEnabled(schoolData?.records_public === true);
      setActiveEvent(eventObj); setIsAuthenticated(true);
    } catch (e) { setErrorMsg('Invalid code. Please check with your school.'); } finally { setIsLoading(false); }
  };

  const fetchLiveData = useCallback(async (eventId) => {
    try {
      await supabase.rpc('set_config', { setting: 'app.parent_access_code', value: activeEvent?.parent_access_code || '', is_local: true });
      const { data: activities } = await supabase.from('event_activities').select('id, name, activity_type, age_group, gender').eq('event_id', eventId);
      if (!activities || activities.length === 0) return;
      const { data: results } = await fetchAllRows('event_results', '*, students(first_name, last_name, house)', ['event_activity_id', 'student_id'], q => q.in('event_activity_id', activities.map(a => a.id)));
      results.sort((a, b) => (b.recorded_at || '').localeCompare(a.recorded_at || ''));

      // FIX: Use shared calculateStandings — also mutates results with calculated_points
      const newStandings = calculateStandings(results, activities, houseColors);
      setStandings(newStandings);

      setRecentResults(results.slice(0, 15).map(r => {
        const act    = activities.find(a => a.id === r.event_activity_id);
        const suffix = act?.activity_type === 'track' ? 's' : 'm';
        const isPlacing = act?.activity_type === 'placing';
        const placing = isPlacing ? Math.round(r.result_value) : null;
        const podiumLabel = placing === 1 ? '🥇 1st' : placing === 2 ? '🥈 2nd' : placing === 3 ? '🥉 3rd' : null;
        let timeStr  = '';
        try { timeStr = new Date(r.recorded_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); } catch (e) { timeStr = 'Just now'; }
        const sd = (Array.isArray(r.students) ? r.students[0] : r.students) || {};
        const houseColorClass = getHouseColor(sd.house, houseColors);
        return {
          id:             r.id,
          event:          `${act?.age_group} ${act?.gender} ${act?.name}`,
          time:           timeStr,
          winner:         `${sd.first_name || 'Unknown'} ${sd.last_name?.charAt(0) ? sd.last_name.charAt(0)+'.' : ''}`,
          house:          sd.house || 'Unassigned',
          houseColorClass,
          houseColorHex:  getHouseColorHex(houseColorClass),
          metric:         isPlacing ? null : (act?.activity_type === 'track' && parseFloat(r.result_value) >= 9000 ? `Pos ${Math.round(parseFloat(r.result_value)) - 9000}` : `${r.result_value}${suffix}`),
          podiumLabel,
          isRecord:       r.is_new_record,
          points:         r.calculated_points || 0,
        };
      }));
    } catch (e) { console.error('Live fetch error:', e); }
  }, [houseColors]);

  useEffect(() => {
    if (!isAuthenticated || !activeEvent) return;
    fetchLiveData(activeEvent.id);
    const interval = setInterval(() => fetchLiveData(activeEvent.id), 10000);
    return () => clearInterval(interval);
  }, [isAuthenticated, activeEvent, fetchLiveData]);

  const handleChildSearch = async (e) => {
    e.preventDefault();
    const term = childSearch.trim();
    if (term.length < 2) { setSearchError('Please enter at least 2 characters.'); return; }
    setIsSearching(true); setSearchError(''); setChildResults(null);
    try {
      await supabase.rpc('set_config', { setting: 'app.parent_access_code', value: activeEvent?.parent_access_code || '', is_local: true });
      // Find students in this event's school whose name matches
      const { data: activities } = await supabase.from('event_activities').select('id, name, activity_type, age_group, gender').eq('event_id', activeEvent.id);
      if (!activities || activities.length === 0) { setChildResults([]); return; }

      // Search students via secure RPC — anon cannot query students table directly
      const { data: students, error: searchErr } = await supabase.rpc('search_students_for_parent', {
        p_access_code: activeEvent.parent_access_code,
        p_search: term,
      });
      if (searchErr) throw searchErr;

      if (!students || students.length === 0) { setChildResults([]); return; }

      // For each matched student, find their results in this event
      const actIds = activities.map(a => a.id);
      const { data: results } = await supabase.from('event_results')
        .select('*')
        .in('event_activity_id', actIds)
        .in('student_id', students.map(s => s.id));

      const enriched = students.map(student => {
        const studentResults = (results || [])
          .filter(r => r.student_id === student.id)
          .map(r => {
            const act = activities.find(a => a.id === r.event_activity_id);
            const suffix = act?.activity_type === 'track' ? 's' : 'm';
            return {
              eventName: `${act?.age_group} ${act?.gender} ${act?.name}`,
              value: `${r.result_value}${suffix}`,
              isRecord: r.is_new_record,
              points: r.calculated_points || 0,
            };
          });
        return { ...student, results: studentResults };
      }).filter(s => s.results.length > 0 || students.length <= 3);

      setChildResults(enriched);
    } catch (e) {
      setSearchError('Search failed. Please try again.');
    } finally {
      setIsSearching(false);
    }
  };

  if (!isAuthenticated) {
    return (
      <div className="min-h-screen bg-slate-100 dark:bg-slate-900 flex flex-col items-center justify-center p-4">
        <Card className="max-w-md w-full dark:bg-slate-800 dark:border-slate-700">
          <div className="text-center mb-6">
            <Trophy size={48} className="mx-auto text-sky-500 mb-4"/>
            <h1 className="text-2xl font-bold text-slate-900 dark:text-white">Live Spectator View</h1>
            <p className="text-slate-500 dark:text-slate-400 text-sm mt-2">Enter the access code provided by your school.</p>
          </div>
          <form onSubmit={handleVerifyCode} className="space-y-4">
            {errorMsg && <div className="text-red-600 text-sm font-medium text-center bg-red-50 dark:bg-red-900/20 dark:text-red-400 p-2 rounded">{errorMsg}</div>}
            <input type="text" value={accessCode} onChange={(e) => setAccessCode(e.target.value)} placeholder="Enter Access Code" className="w-full px-4 py-3 rounded-lg border border-slate-300 dark:border-slate-600 dark:bg-slate-700 dark:text-white focus:ring-2 focus:ring-sky-400 outline-none uppercase font-mono text-center tracking-widest text-lg" maxLength={10} required/>
            <Button type="submit" className="w-full" disabled={isLoading}>
              {isLoading ? <Loader2 className="animate-spin mx-auto" size={20}/> : 'View Live Results'}
            </Button>
            <Button onClick={() => onNavigate('login')} variant="secondary" className="w-full">Back to Login</Button>
          </form>
        </Card>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-900">
      <header className="bg-sky-600 dark:bg-sky-700 text-white sticky top-0 z-10 shadow-md">
        <div className="p-4 max-w-3xl mx-auto flex justify-between items-center">
          <div className="flex items-center gap-2"><Trophy size={20}/><h1 className="font-bold truncate max-w-[150px] sm:max-w-xs">{activeEvent?.name || 'Live Athletics'}</h1></div>
          <div className="flex items-center gap-4">
            <div className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-emerald-100 bg-emerald-800/40 px-2 py-1 rounded-full">
              <span className="relative flex h-2 w-2"><span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-300 opacity-75"></span><span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-400"></span></span>
              Live Sync
            </div>
            <button onClick={() => setIsAuthenticated(false)} className="text-sm opacity-80 hover:opacity-100">Exit</button>
          </div>
        </div>
        <div className="flex border-t border-emerald-500/50 max-w-3xl mx-auto">
          <button onClick={() => setActiveTab('standings')} className={`flex-1 py-3 text-sm font-semibold text-center border-b-2 transition-colors ${activeTab === 'standings' ? 'border-white text-white' : 'border-transparent text-emerald-100/70 hover:text-white'}`}>Standings</button>
          <button onClick={() => setActiveTab('results')}   className={`flex-1 py-3 text-sm font-semibold text-center border-b-2 transition-colors ${activeTab === 'results'   ? 'border-white text-white' : 'border-transparent text-emerald-100/70 hover:text-white'}`}>Results</button>
          <button onClick={() => setActiveTab('child')}     className={`flex-1 py-3 text-sm font-semibold text-center border-b-2 transition-colors ${activeTab === 'child'     ? 'border-white text-white' : 'border-transparent text-emerald-100/70 hover:text-white'}`}>My Child</button>
          {recordsBoardEnabled && <button onClick={() => setActiveTab('records')} className={`flex-1 py-3 text-sm font-semibold text-center border-b-2 transition-colors ${activeTab === 'records' ? 'border-white text-white' : 'border-transparent text-sky-100/70 hover:text-white'}`}>🏅 Records</button>}
        </div>
      </header>

      <main className="max-w-3xl mx-auto p-4 py-6 space-y-4">
        {activeTab === 'standings' && (
          <div className="space-y-3">
            {standings.length === 0 ? (
              <div className="text-center py-12 text-slate-500">Waiting for first results to calculate standings...</div>
            ) : standings.map((house, i) => (
              <div key={house.name} className="bg-white p-4 rounded-xl shadow-sm border border-slate-200 flex items-center justify-between">
                <div className="flex items-center gap-4">
                  <span className="text-2xl font-bold text-slate-300 w-6">{i + 1}</span>
                  <div className={`w-4 h-12 rounded-full ${house.color}`}></div>
                  <span className="font-semibold text-lg text-slate-900">{house.name}</span>
                </div>
                <span className="text-3xl font-bold text-slate-800 tracking-tight">{house.points} <span className="text-sm text-slate-500 font-normal">pts</span></span>
              </div>
            ))}
          </div>
        )}

        {activeTab === 'results' && (
          <div className="space-y-4">
            {recentResults.length === 0 ? (
              <div className="text-center py-12 text-slate-500">No results recorded yet.</div>
            ) : recentResults.map(result => (
              // FIX: Use houseColorHex (actual CSS hex value) for the inline border-left color
              <div key={result.id} className="bg-white rounded-xl shadow-sm border border-slate-200 p-4 border-l-4" style={{ borderLeftColor: result.houseColorHex }}>
                <div className="flex justify-between items-start mb-2">
                  <h3 className="font-bold text-slate-900">{result.event}</h3>
                  <span className="text-xs font-medium text-slate-400 flex items-center gap-1"><Clock size={12}/> {result.time}</span>
                </div>
                <div className="flex items-center justify-between mt-2 pt-2 border-t border-slate-100">
                  <div className="flex items-center gap-2">
                    <Trophy size={16} className="text-amber-500"/>
                    <span className="font-medium text-slate-700">{result.winner}</span>
                    <span className="text-xs text-slate-500">({result.house})</span>
                  </div>
                  <div className="flex items-center gap-3">
                    {result.points > 0 && <span className="text-xs font-bold text-sky-600 bg-sky-50 px-2 py-1 rounded">+{result.points} pts</span>}
                    {result.podiumLabel && <span className="font-bold px-2 py-1 rounded bg-amber-50 text-amber-800 text-sm">{result.podiumLabel}</span>}
                    {result.metric && <span className={`font-mono font-bold px-2 py-1 rounded text-sm ${result.isRecord ? 'bg-amber-100 text-amber-800 border border-amber-200' : 'bg-slate-100 text-slate-800'}`}>
                      {result.isRecord && <Medal size={12} className="inline mr-1 -mt-0.5 text-amber-500"/>}
                      {result.metric}
                    </span>}
                  </div>
                </div>
              </div>
            ))}
            <div className="text-center py-4">
              <span className="text-xs font-medium text-slate-400 uppercase tracking-wider flex items-center justify-center gap-2">
                <Radio size={14} className="animate-pulse text-emerald-500"/> Auto-updating every 10s...
              </span>
            </div>
          </div>
        )}

        {activeTab === 'child' && (
          <div className="space-y-4">
            <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-5">
              <h2 className="font-bold text-slate-900 text-lg mb-1">Find My Child's Results</h2>
              <p className="text-sm text-slate-500 mb-4">Search by your child's first or last name to see their personal results for today's event.</p>
              <form onSubmit={handleChildSearch} className="flex gap-2">
                <div className="relative flex-1">
                  <Search className="absolute left-3 top-2.5 text-slate-400" size={18}/>
                  <input
                    type="text"
                    value={childSearch}
                    onChange={e => { setChildSearch(e.target.value); setSearchError(''); setChildResults(null); }}
                    placeholder="e.g., Smith or Jason"
                    className="w-full pl-10 pr-4 py-2 border border-slate-300 rounded-lg outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </div>
                <button type="submit" disabled={isSearching} className="px-4 py-2 bg-sky-500 hover:bg-sky-600 text-white font-semibold rounded-lg transition-colors disabled:opacity-50 flex items-center gap-2">
                  {isSearching ? <Loader2 className="animate-spin" size={18}/> : <Search size={18}/>}
                  Search
                </button>
              </form>
              {searchError && <p className="text-red-600 text-sm mt-2 flex items-center gap-1"><AlertCircle size={14}/> {searchError}</p>}
            </div>

            {childResults !== null && (
              childResults.length === 0 ? (
                <div className="text-center py-10 text-slate-500 bg-white rounded-xl border border-slate-200">
                  <Users size={36} className="mx-auto mb-3 text-slate-300"/>
                  <p className="font-semibold">No results found</p>
                  <p className="text-sm mt-1">No students matching that name have recorded results yet.</p>
                </div>
              ) : (
                <div className="space-y-4">
                  {childResults.map(student => (
                    <div key={student.id} className="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden">
                      <div className="p-4 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
                        <div>
                          <h3 className="font-bold text-slate-900 text-lg">{student.first_name} {student.last_name}</h3>
                          <div className="flex items-center gap-2 mt-1">
                            <span className="text-xs font-semibold text-slate-500 bg-slate-200 px-2 py-0.5 rounded">{student.age_group}</span>
                            <span className="text-xs font-semibold text-slate-500 bg-slate-200 px-2 py-0.5 rounded">{student.gender}</span>
                            <span className="flex items-center gap-1 text-xs font-bold px-2 py-0.5 rounded" style={{ backgroundColor: getHouseColorHex(getHouseColor(student.house, houseColors)) + '22', color: getHouseColorHex(getHouseColor(student.house, houseColors)) }}>
                              <span className={`w-2 h-2 rounded-full inline-block ${getHouseColor(student.house, houseColors)}`}></span>
                              {student.house || 'Unassigned'}
                            </span>
                          </div>
                        </div>
                        {student.results.length > 0 && (
                          <div className="text-right">
                            <p className="text-2xl font-black text-emerald-600">{student.results.reduce((sum, r) => sum + (r.points || 0), 0)}</p>
                            <p className="text-xs text-slate-500 font-semibold">total pts</p>
                          </div>
                        )}
                      </div>
                      {student.results.length === 0 ? (
                        <div className="p-4 text-sm text-slate-400 italic">No results recorded yet for this event.</div>
                      ) : (
                        <div className="divide-y divide-slate-100">
                          {student.results.map((r, i) => (
                            <div key={i} className="px-4 py-3 flex items-center justify-between">
                              <div>
                                <p className="font-semibold text-slate-800 text-sm">{r.eventName}</p>
                                {r.isRecord && <p className="text-xs text-amber-600 font-bold flex items-center gap-1 mt-0.5"><Medal size={12}/> New Record!</p>}
                              </div>
                              <div className="flex items-center gap-3">
                                {r.points > 0 && <span className="text-xs font-bold text-blue-600 bg-blue-50 px-2 py-1 rounded">+{r.points} pts</span>}
                                <span className={`font-mono font-bold px-3 py-1 rounded text-sm ${r.isRecord ? 'bg-amber-100 text-amber-800 border border-amber-200' : 'bg-slate-100 text-slate-900'}`}>{r.value}</span>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )
            )}
          </div>
        )}

        {activeTab === 'records' && recordsBoardEnabled && (
          <PublicRecordBoard schoolId={activeEvent.school_id}/>
        )}
      </main>
    </div>
  );
};

const PublicRecordBoard = ({ schoolId }) => {
  const [records, setRecords]   = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [filterAge, setFilterAge] = useState('All');

  useEffect(() => {
    const fetch = async () => {
      const { data: recs } = await supabase.from('historical_records').select('*').eq('school_id', schoolId).order('activity_name').order('age_group');
      setRecords(recs || []);
      setIsLoading(false);
    };
    fetch();
  }, [schoolId]);

  const schoolName = () => '';
  const ageGroups  = [...new Set(records.map(r => r.age_group))].sort();
  const filtered   = filterAge === 'All' ? records : records.filter(r => r.age_group === filterAge);
  const activities = [...new Set(filtered.map(r => r.activity_name))].sort();

  const map = {};
  filtered.forEach(r => {
    const key = `${r.activity_name}||${r.age_group}`;
    if (!map[key]) map[key] = [];
    map[key].push(r);
  });

  if (isLoading) return <div className="flex justify-center py-12"><Loader2 className="animate-spin text-white/40" size={28}/></div>;

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-4">
        <h2 className="font-bold text-slate-900 text-lg mb-1">🏅 Records Board</h2>
        <p className="text-sm text-slate-500 mb-4">All-time records across participating schools.</p>
        <div className="flex flex-wrap gap-2">
          {['All', ...ageGroups].map(ag => (
            <button key={ag} onClick={() => setFilterAge(ag)}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${filterAge === ag ? 'bg-sky-500 text-white' : 'bg-slate-100 text-slate-600'}`}>
              {ag}
            </button>
          ))}
        </div>
      </div>

      {activities.length === 0 ? (
        <div className="text-center py-10 text-white/60">No records have been posted yet.</div>
      ) : activities.map(activity => {
        const ageKeys = ageGroups.filter(ag => map[`${activity}||${ag}`]);
        return (
          <div key={activity} className="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden">
            <div className="px-4 py-3 bg-slate-800 flex items-center gap-2">
              <Trophy size={14} className="text-amber-400"/>
              <span className="font-bold text-white text-sm">{activity}</span>
            </div>
            {ageKeys.map(ag => {
              const entries = (map[`${activity}||${ag}`] || []).sort((a, b) => b.record_value - a.record_value);
              const best = entries[0];
              return (
                <div key={ag} className="px-4 py-3 border-b border-slate-100 last:border-0 flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <span className="text-xs font-bold bg-blue-100 text-blue-700 px-2 py-0.5 rounded-full">{ag}</span>
                    <div>
                      <p className="font-bold text-slate-800 text-sm">{best.holder_name}</p>
                      <p className="text-xs text-slate-400">{schoolName(best.school_id)} · {best.record_year}</p>
                    </div>
                  </div>
                  <span className={`font-bold text-base ${best.school_id === schoolId ? 'text-amber-500' : 'text-slate-700'}`}>
                    {best.record_value} {best.school_id === schoolId && '★'}
                  </span>
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
};

// ==========================================
// 13. SCHOOL REGISTRATION
// ==========================================
const SchoolRegistration = ({ onSuccess, onBack }) => {
  const [schoolName, setSchoolName]   = useState('');
  const [firstName, setFirstName]     = useState('');
  const [lastName, setLastName]       = useState('');
  const [email, setEmail]             = useState('');
  const [password, setPassword]       = useState('');
  const [confirm, setConfirm]         = useState('');
  const [loading, setLoading]         = useState(false);
  const [errorMsg, setErrorMsg]       = useState('');

  const handleSubmit = async (e) => {
    e.preventDefault();
    setErrorMsg('');
    if (password !== confirm) { setErrorMsg('Passwords do not match.'); return; }
    if (password.length < 8)  { setErrorMsg('Password must be at least 8 characters.'); return; }
    setLoading(true);
    let createdAuthId = null;
    let createdSchoolId = null;
    try {
      const { data: authData, error: authErr } = await supabase.auth.signUp({ email, password });
      if (authErr) throw authErr;
      if (!authData.user) throw new Error('Account creation failed. Please try again.');
      createdAuthId = authData.user.id;

      const { data: schoolData, error: schoolErr } = await supabase
        .from('schools').insert({ name: schoolName.trim() }).select().single();
      if (schoolErr) throw schoolErr;
      createdSchoolId = schoolData.id;

      const { error: userErr } = await supabase.from('users').insert({
        id: createdAuthId, school_id: createdSchoolId,
        email, first_name: firstName.trim(), last_name: lastName.trim(), role: 'organiser',
      });
      if (userErr) throw userErr;

      const { data: userData } = await supabase.from('users').select('*').eq('id', createdAuthId).single();
      onSuccess(userData);
    } catch (err) {
      // Clean up any partial inserts so there are no orphaned records
      if (createdSchoolId) await supabase.from('schools').delete().eq('id', createdSchoolId).catch(() => {});
      if (createdAuthId)   await supabase.auth.admin.deleteUser(createdAuthId).catch(() => {});
      setErrorMsg(err.message || 'Registration failed. Please try again.');
    } finally { setLoading(false); }
  };

  const Field = ({ label, type = 'text', value, onChange, placeholder }) => (
    <div>
      <label className="block text-sm font-semibold text-slate-700 mb-1.5">{label}</label>
      <input type={type} required value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder}
        className="w-full px-4 py-2.5 border border-slate-200 rounded-xl focus:ring-2 focus:ring-sky-400 focus:border-transparent outline-none text-sm bg-slate-50 focus:bg-white transition-colors"/>
    </div>
  );

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-900 via-blue-950 to-slate-900 flex items-center justify-center p-4">
      <div className="max-w-md w-full">
        <div className="text-center mb-6">
          <div className="mb-3">
            <img src="/favicon.svg" width="72" height="72" alt="SportsDay Pro"/>
          </div>
          <h1 className="text-2xl font-black text-white">Register Your School</h1>
          <p className="text-slate-400 text-sm mt-1">Get started with SportsDay Pro</p>
        </div>
        <div className="bg-white rounded-2xl shadow-2xl p-6 space-y-4">
          {errorMsg && (
            <div className="bg-red-50 text-red-700 p-3 rounded-xl text-sm flex items-center gap-2 border border-red-100">
              <AlertCircle size={15} className="shrink-0"/> {errorMsg}
            </div>
          )}
          <form onSubmit={handleSubmit} className="space-y-3">
            <Field label="School Name" value={schoolName} onChange={setSchoolName} placeholder="e.g., Sunridge Primary School"/>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Your First Name" value={firstName} onChange={setFirstName} placeholder="Jason"/>
              <Field label="Last Name"       value={lastName}  onChange={setLastName}  placeholder="Beckman"/>
            </div>
            <Field label="Email Address" type="email" value={email} onChange={setEmail} placeholder="you@school.edu"/>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Password"         type="password" value={password} onChange={setPassword} placeholder="Min 8 chars"/>
              <Field label="Confirm Password" type="password" value={confirm}  onChange={setConfirm}  placeholder="Repeat"/>
            </div>
            <div className="pt-1">
              <Button type="submit" className="w-full justify-center !py-3" disabled={loading}>
                {loading ? <><Loader2 className="animate-spin" size={16}/> Creating account...</> : 'Create School Account'}
              </Button>
            </div>
          </form>
          <button onClick={onBack} className="w-full text-sm text-slate-400 hover:text-slate-600 transition-colors py-1">
            Already have an account? Sign in
          </button>
        </div>
      </div>
    </div>
  );
};

// ==========================================
// 14. SUPER ADMIN PANEL
// ==========================================
// ─── RECORD BOARD ────────────────────────────────────────────────────────────
const AGE_GROUPS = ['U10', 'U11', 'U12', 'U13', 'U14', 'U15', 'U16', 'U17', 'U18'];

const RecordBoardModule = ({ user, showToast }) => {
  const [records, setRecords]         = useState([]);
  const [schools, setSchools]         = useState([]);
  const [isLoading, setIsLoading]     = useState(true);
  const [tab, setTab]                 = useState('board');   // 'board' | 'manage'
  const [showForm, setShowForm]       = useState(false);
  const [editingRecord, setEditingRecord] = useState(null);
  const [filterAge, setFilterAge]     = useState('All');
  const [deleteConfirmId, setDeleteConfirmId] = useState(null);
  const [clearConfirm, setClearConfirm]       = useState(false);
  const [form, setForm] = useState({ activity_name: '', age_group: 'U10', record_value: '', holder_name: '', record_year: new Date().getFullYear() });

  const fetchData = async () => {
    setIsLoading(true);
    const [{ data: recs }, { data: scs }] = await Promise.all([
      supabase.from('historical_records').select('*').order('activity_name').order('age_group'),
      supabase.from('schools').select('id, name'),
    ]);
    setRecords(recs || []);
    setSchools(scs || []);
    setIsLoading(false);
  };

  useEffect(() => { fetchData(); }, []);

  const schoolName = (id) => schools.find(s => s.id === id)?.name || 'Unknown';
  const mySchoolId = user.school_id;

  // Group all records by activity then age group — keep only the best per slot across all schools
  const buildBoard = () => {
    const filtered = filterAge === 'All' ? records : records.filter(r => r.age_group === filterAge);
    const map = {};
    filtered.forEach(r => {
      const key = `${r.activity_name}||${r.age_group}`;
      if (!map[key]) map[key] = [];
      map[key].push(r);
    });
    // Sort each slot so lowest value is first (assumes lower = better for times; for distance higher = better — we'll show all entries ranked)
    const activities = [...new Set(filtered.map(r => r.activity_name))].sort();
    return { map, activities };
  };

  const { map, activities } = buildBoard();

  const openAdd = () => {
    setEditingRecord(null);
    setForm({ activity_name: '', age_group: 'U10', record_value: '', holder_name: '', record_year: new Date().getFullYear() });
    setShowForm(true);
  };

  const openEdit = (rec) => {
    setEditingRecord(rec);
    setForm({ activity_name: rec.activity_name, age_group: rec.age_group, record_value: rec.record_value, holder_name: rec.holder_name, record_year: rec.record_year });
    setShowForm(true);
  };

  const handleSave = async () => {
    if (!form.activity_name.trim() || !form.holder_name.trim() || !form.record_value) {
      showToast('Please fill in all fields', 'error'); return;
    }
    const payload = { ...form, record_value: parseFloat(form.record_value), school_id: mySchoolId };
    let error;
    if (editingRecord) {
      ({ error } = await supabase.from('historical_records').update(payload).eq('id', editingRecord.id));
    } else {
      ({ error } = await supabase.from('historical_records').insert(payload));
    }
    if (error) { showToast('Save failed: ' + error.message, 'error'); return; }
    showToast(editingRecord ? 'Record updated!' : 'Record added!');
    setShowForm(false);
    fetchData();
  };

  const handleDelete = (id) => setDeleteConfirmId(id);
  const confirmDelete = async () => {
    const id = deleteConfirmId;
    setDeleteConfirmId(null);
    const { error } = await supabase.from('historical_records').delete().eq('id', id);
    if (error) { showToast('Delete failed', 'error'); return; }
    showToast('Record removed');
    fetchData();
  };

  const handleClearAllRecords = async () => {
    setClearConfirm(false);
    const [r1, r2] = await Promise.all([
      supabase.from('historical_records').delete().eq('school_id', mySchoolId),
      supabase.from('event_records').delete().eq('school_id', mySchoolId),
    ]);
    if (r1.error || r2.error) { showToast('Failed to clear records', 'error'); return; }
    showToast('All records cleared');
    fetchData();
  };

  const myRecords = records.filter(r => r.school_id === mySchoolId);
  const ageGroups = [...new Set(records.map(r => r.age_group))].sort();

  return (
    <div className="space-y-6">
      <ConfirmModal isOpen={clearConfirm} title="Clear all records?" message={`This will permanently delete all your school's records from the board and all event records. This cannot be undone.`} confirmText="Clear all" onConfirm={handleClearAllRecords} onCancel={() => setClearConfirm(false)}/>
      {/* Header */}
      <div className="flex items-center justify-between pb-5 border-b border-slate-100 dark:border-slate-700">
        <div>
          <div className="flex items-center gap-2">
            <Medal size={20} className="text-amber-500"/>
            <h2 className="text-xl font-bold text-slate-900 dark:text-white">Records Board</h2>
          </div>
          <p className="text-sm text-slate-500 mt-0.5">Manage your school's records. The public toggle in Super Admin only controls parent portal visibility — you can always manage records here.</p>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={() => setTab('board')} className={`px-4 py-2 rounded-xl text-sm font-semibold transition-colors ${tab === 'board' ? 'bg-sky-500 text-white' : 'bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-600'}`}>Board</button>
          <button onClick={() => setTab('manage')} className={`px-4 py-2 rounded-xl text-sm font-semibold transition-colors ${tab === 'manage' ? 'bg-sky-500 text-white' : 'bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-600'}`}>My School's Records</button>
        </div>
      </div>

      {isLoading ? (
        <div className="flex justify-center py-16"><Loader2 className="animate-spin text-slate-300" size={28}/></div>
      ) : tab === 'board' ? (
        <>
          {/* Age group filter */}
          <div className="flex items-center gap-2 flex-wrap">
            {['All', ...ageGroups].map(ag => (
              <button key={ag} onClick={() => setFilterAge(ag)}
                className={`px-3 py-1.5 rounded-lg text-sm font-semibold transition-colors ${filterAge === ag ? 'bg-amber-500 text-white' : 'bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-600'}`}>
                {ag}
              </button>
            ))}
          </div>

          {activities.length === 0 ? (
            <div className="text-center py-16 text-slate-400">
              <Medal size={40} className="mx-auto mb-3 opacity-30"/>
              <p className="font-semibold">No records yet</p>
              <p className="text-sm mt-1">Schools can add their records from the "My School's Records" tab</p>
            </div>
          ) : (
            <div className="space-y-5">
              {activities.map(activity => {
                const ageKeys = ageGroups.filter(ag => map[`${activity}||${ag}`]);
                return (
                  <Card key={activity} className="!p-0 overflow-hidden">
                    <div className="px-6 py-3.5 bg-gradient-to-r from-slate-800 to-slate-700 dark:from-slate-700 dark:to-slate-600 flex items-center gap-2">
                      <Trophy size={15} className="text-amber-400"/>
                      <h3 className="font-bold text-white text-sm tracking-wide">{activity}</h3>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-sm">
                        <thead className="bg-slate-50 dark:bg-slate-700/50 border-b border-slate-100 dark:border-slate-600 text-xs text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                          <tr>
                            <th className="px-5 py-3 text-left font-semibold">Age Group</th>
                            <th className="px-5 py-3 text-left font-semibold">Record</th>
                            <th className="px-5 py-3 text-left font-semibold">Holder</th>
                            <th className="px-5 py-3 text-left font-semibold">School</th>
                            <th className="px-5 py-3 text-left font-semibold">Year</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-slate-700">
                          {ageKeys.map(ag => {
                            const entries = (map[`${activity}||${ag}`] || []).sort((a, b) => b.record_value - a.record_value);
                            return entries.map((rec, i) => (
                              <tr key={rec.id} className={`transition-colors ${rec.school_id === mySchoolId ? 'bg-amber-50 dark:bg-amber-900/20 hover:bg-amber-100/60 dark:hover:bg-amber-900/30' : 'hover:bg-slate-50 dark:hover:bg-slate-700/30'}`}>
                                {i === 0 && (
                                  <td className="px-5 py-3.5 font-bold text-slate-700 dark:text-slate-300" rowSpan={entries.length}>
                                    <Badge color="blue">{ag}</Badge>
                                  </td>
                                )}
                                <td className="px-5 py-3.5">
                                  <div className="flex items-center gap-2">
                                    {i === 0 && <span className="text-amber-500">🥇</span>}
                                    {i === 1 && <span className="text-slate-400">🥈</span>}
                                    {i === 2 && <span className="text-amber-700">🥉</span>}
                                    <span className={`font-bold ${i === 0 ? 'text-amber-600 dark:text-amber-400 text-base' : 'text-slate-600 dark:text-slate-300'}`}>{rec.record_value}</span>
                                  </div>
                                </td>
                                <td className="px-5 py-3.5 text-slate-700 dark:text-slate-300 font-medium">{rec.holder_name}</td>
                                <td className="px-5 py-3.5">
                                  <span className={`text-sm font-semibold ${rec.school_id === mySchoolId ? 'text-amber-600 dark:text-amber-400' : 'text-slate-500 dark:text-slate-400'}`}>
                                    {schoolName(rec.school_id)} {rec.school_id === mySchoolId && '★'}
                                  </span>
                                </td>
                                <td className="px-5 py-3.5 text-slate-400 text-xs">{rec.record_year}</td>
                              </tr>
                            ));
                          })}
                        </tbody>
                      </table>
                    </div>
                  </Card>
                );
              })}
            </div>
          )}
        </>
      ) : (
        /* ── MANAGE TAB ── */
        <>
          <div className="flex justify-between items-center">
            <p className="text-sm text-slate-500">{myRecords.length} record{myRecords.length !== 1 ? 's' : ''} from your school</p>
            <div className="flex items-center gap-2">
              {myRecords.length > 0 && (
                <button onClick={() => setClearConfirm(true)} className="flex items-center gap-1.5 px-3 py-2 rounded-xl text-sm font-semibold text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors">
                  <Trash2 size={14}/> Clear all
                </button>
              )}
              <Button onClick={openAdd}><Plus size={16}/> Add Record</Button>
            </div>
          </div>

          {myRecords.length === 0 ? (
            <div className="text-center py-16 text-slate-400">
              <Medal size={40} className="mx-auto mb-3 opacity-30"/>
              <p className="font-semibold">No records added yet</p>
              <p className="text-sm mt-1">Click "Add Record" to start building your school's history</p>
            </div>
          ) : (
            <Card className="!p-0 overflow-hidden">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 border-b border-slate-100 text-xs text-slate-500 uppercase tracking-wider">
                  <tr>
                    <th className="px-5 py-3 text-left font-semibold">Event</th>
                    <th className="px-5 py-3 text-left font-semibold">Age</th>
                    <th className="px-5 py-3 text-left font-semibold">Value</th>
                    <th className="px-5 py-3 text-left font-semibold">Holder</th>
                    <th className="px-5 py-3 text-left font-semibold">Year</th>
                    <th className="px-5 py-3"/>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50">
                  {myRecords.map(rec => (
                    <tr key={rec.id} className="hover:bg-slate-50 transition-colors">
                      <td className="px-5 py-3.5 font-semibold text-slate-800">{rec.activity_name}</td>
                      <td className="px-5 py-3.5"><Badge color="blue">{rec.age_group}</Badge></td>
                      <td className="px-5 py-3.5 font-bold text-amber-600">{rec.record_value}</td>
                      <td className="px-5 py-3.5 text-slate-600">{rec.holder_name}</td>
                      <td className="px-5 py-3.5 text-slate-400 text-xs">{rec.record_year}</td>
                      <td className="px-5 py-3.5">
                        <div className="flex items-center gap-2 justify-end">
                          <button onClick={() => openEdit(rec)} className="p-1.5 rounded-lg hover:bg-blue-50 text-slate-400 hover:text-blue-600 transition-colors"><Edit size={14}/></button>
                          <button onClick={() => handleDelete(rec.id)} className="p-1.5 rounded-lg hover:bg-red-50 text-slate-400 hover:text-red-500 transition-colors"><Trash2 size={14}/></button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          )}
        </>
      )}

      {/* ── ADD / EDIT FORM MODAL ── */}
      {showForm && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md">
            <div className="px-6 pt-6 pb-4 border-b border-slate-100 flex items-center justify-between">
              <h3 className="font-bold text-slate-900">{editingRecord ? 'Edit Record' : 'Add Record'}</h3>
              <button onClick={() => setShowForm(false)} className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-400"><X size={18}/></button>
            </div>
            <div className="p-6 space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">Event / Activity Name</label>
                <input value={form.activity_name} onChange={e => setForm(f => ({ ...f, activity_name: e.target.value }))}
                  placeholder="e.g. 100m Sprint"
                  className="w-full border border-slate-200 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400"/>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">Age Group</label>
                  <select value={form.age_group} onChange={e => setForm(f => ({ ...f, age_group: e.target.value }))}
                    className="w-full border border-slate-200 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400">
                    {AGE_GROUPS.map(ag => <option key={ag}>{ag}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">Record Value</label>
                  <input type="number" step="0.01" value={form.record_value} onChange={e => setForm(f => ({ ...f, record_value: e.target.value }))}
                    placeholder="e.g. 12.45"
                    className="w-full border border-slate-200 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400"/>
                </div>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">Record Holder Name</label>
                <input value={form.holder_name} onChange={e => setForm(f => ({ ...f, holder_name: e.target.value }))}
                  placeholder="e.g. Jane Smith (Eagle House)"
                  className="w-full border border-slate-200 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400"/>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">Year Set</label>
                <input type="number" value={form.record_year} onChange={e => setForm(f => ({ ...f, record_year: parseInt(e.target.value) }))}
                  className="w-full border border-slate-200 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400"/>
              </div>
            </div>
            <div className="px-6 pb-6 flex gap-3">
              <button onClick={() => setShowForm(false)} className="flex-1 py-2.5 rounded-xl border border-slate-200 text-sm font-semibold text-slate-600 hover:bg-slate-50 transition-colors">Cancel</button>
              <button onClick={handleSave} className="flex-1 py-2.5 rounded-xl bg-sky-500 text-white text-sm font-semibold hover:bg-sky-600 transition-colors">Save Record</button>
            </div>
          </div>
        </div>
      )}

      <ConfirmModal
        isOpen={!!deleteConfirmId}
        title="Delete Record"
        message="Delete this record permanently? This cannot be undone."
        confirmText="Delete"
        onConfirm={confirmDelete}
        onCancel={() => setDeleteConfirmId(null)}
      />
    </div>
  );
};

const SuperAdminPanel = ({ user, onBack }) => {
  const [schools, setSchools]         = useState([]);
  const [isLoading, setIsLoading]     = useState(true);
  const [allUsers, setAllUsers]       = useState([]);
  const [allStudents, setAllStudents] = useState([]);
  const [allEvents, setAllEvents]     = useState([]);
  const [expandedSchool, setExpandedSchool] = useState(null);
  const [recordsPublic, setRecordsPublic] = useState(false);
  const [isExporting, setIsExporting] = useState(false);

  const handleExportBackup = async () => {
    setIsExporting(true);
    try {
      const [
        { data: students },
        { data: events },
        { data: event_activities },
        { data: event_results },
        { data: trial_results },
        { data: school_houses },
        { data: event_records },
        { data: historical_records },
      ] = await Promise.all([
        fetchAllRows('students', '*', ['id'], q => q.eq('school_id', user.school_id)),
        fetchAllRows('events', '*', ['id'], q => q.eq('school_id', user.school_id)),
        fetchAllRows('event_activities', '*', ['id']),
        fetchAllRows('event_results', '*', ['event_activity_id', 'student_id']),
        fetchAllRows('trial_results', '*', ['trial_id', 'student_id', 'activity_name']),
        fetchAllRows('school_houses', '*', ['house_name'], q => q.eq('school_id', user.school_id)),
        fetchAllRows('event_records', '*', ['activity_name', 'age_group', 'gender'], q => q.eq('school_id', user.school_id)),
        fetchAllRows('historical_records', '*', ['id'], q => q.eq('school_id', user.school_id)),
      ]);
      const backup = {
        exported_at: new Date().toISOString(),
        school_id: user.school_id,
        students, events, event_activities, event_results,
        trial_results, school_houses, event_records, historical_records,
      };
      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `sportsday-backup-${new Date().toISOString().split('T')[0]}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      alert('Export failed: ' + e.message);
    } finally { setIsExporting(false); }
  };

  const toggleRecordsBoard = async () => {
    const next = !recordsPublic;
    setRecordsPublic(next);
    await supabase.from('schools').update({ records_public: next }).eq('id', schools[0]?.id ?? '');
  };

  useEffect(() => {
    const fetchAll = async () => {
      setIsLoading(true);
      try {
        const [{ data: sc }, { data: us }, { data: st }, { data: ev }] = await Promise.all([
          supabase.from('schools').select('*').order('created_at', { ascending: false }),
          supabase.from('users').select('id, school_id, role, email, first_name, last_name'),
          supabase.from('students').select('id, school_id'),
          supabase.from('events').select('id, school_id, name, event_date, is_active').order('event_date', { ascending: false }),
        ]);
        setSchools(sc || []); setAllUsers(us || []);
        setAllStudents(st || []); setAllEvents(ev || []);
        if (sc && sc.length > 0) {
          const { data: rp } = await supabase.from('schools').select('records_public').eq('id', sc[0].id).maybeSingle();
          if (rp) setRecordsPublic(rp.records_public);
        }
      } catch (e) { console.error(e); } finally { setIsLoading(false); }
    };
    fetchAll();
  }, []);

  const liveEvents    = allEvents.filter(e => e.is_active);
  const totalStudents = allStudents.length;
  const totalSchools  = schools.length;
  const totalUsers    = allUsers.length;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center gap-3 pb-5 border-b border-slate-100">
        <button onClick={onBack} className="p-2 rounded-xl hover:bg-slate-100 text-slate-400 hover:text-slate-700 transition-colors">
          <ArrowLeft size={20}/>
        </button>
        <div>
          <div className="flex items-center gap-2">
            <Shield size={20} className="text-purple-600"/>
            <h2 className="text-xl font-bold text-slate-900">Platform Overview</h2>
            <Badge color="purple">Super Admin</Badge>
          </div>
          <p className="text-sm text-slate-500 mt-0.5">All schools and activity across SportsDay Pro</p>
          <button onClick={handleExportBackup} disabled={isExporting} className="mt-3 flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold transition-colors disabled:opacity-60">
            {isExporting ? <Loader2 size={15} className="animate-spin"/> : <Download size={15}/>}
            {isExporting ? 'Exporting…' : 'Export Backup (JSON)'}
          </button>
        </div>
      </div>

      {/* Stats */}
      <motion.div className="grid grid-cols-2 md:grid-cols-4 gap-4" variants={staggerContainer} initial="initial" animate="animate">
        <StatCard icon={Building2} label="Schools"        value={totalSchools}  color="purple"/>
        <StatCard icon={Users}     label="Total Users"    value={totalUsers}    color="blue"/>
        <StatCard icon={Activity}  label="Total Students" value={totalStudents} color="emerald"/>
        <StatCard icon={Trophy}    label="Total Events"   value={allEvents.length} color="amber"/>
      </motion.div>

      {/* Platform feature toggles */}
      <Card>
        <h3 className="font-bold text-slate-900 mb-3 flex items-center gap-2"><Settings size={16} className="text-slate-500"/> Feature Flags</h3>
        <div className="flex items-center justify-between py-3 border-b border-slate-100">
          <div>
            <p className="font-semibold text-slate-800 text-sm">Inter-School Records Board</p>
            <p className="text-xs text-slate-500 mt-0.5">Show the public Records tab in the parent portal. Enable once multiple schools are live.</p>
          </div>
          <button
            onClick={toggleRecordsBoard}
            className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none ${recordsPublic ? 'bg-sky-500' : 'bg-slate-200'}`}>
            <span className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${recordsPublic ? 'translate-x-6' : 'translate-x-1'}`}/>
          </button>
        </div>
      </Card>

      {/* Live right now */}
      {liveEvents.length > 0 && (
        <div className="bg-sky-50 border border-sky-100 rounded-2xl p-5">
          <h3 className="font-bold text-sky-900 flex items-center gap-2 mb-3">
            <span className="relative flex h-2.5 w-2.5">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-sky-400 opacity-75"/>
              <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-sky-500"/>
            </span>
            Live Right Now — {liveEvents.length} active event{liveEvents.length > 1 ? 's' : ''}
          </h3>
          <div className="space-y-2">
            {liveEvents.map(ev => {
              const school = schools.find(s => s.id === ev.school_id);
              return (
                <div key={ev.id} className="flex items-center justify-between bg-white rounded-xl px-4 py-3 border border-sky-100">
                  <div>
                    <p className="font-semibold text-slate-900 text-sm">{ev.name}</p>
                    <p className="text-xs text-slate-400">{school?.name || 'Unknown School'}</p>
                  </div>
                  <Badge color="sky">{ev.event_date}</Badge>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Schools table */}
      {isLoading ? (
        <div className="flex justify-center py-12"><Loader2 className="animate-spin text-slate-300" size={28}/></div>
      ) : (
        <Card className="!p-0 overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between">
            <h3 className="font-bold text-slate-900">Registered Schools</h3>
            <p className="text-sm text-slate-400">Click a school to see its users</p>
          </div>
          <div className="divide-y divide-slate-50">
            {schools.map(school => {
              const schoolUsers   = allUsers.filter(u => u.school_id === school.id);
              const organisers    = schoolUsers.filter(u => u.role === 'organiser');
              const staff         = schoolUsers.filter(u => u.role === 'staff');
              const studentCount  = allStudents.filter(s => s.school_id === school.id).length;
              const schoolEvents  = allEvents.filter(e => e.school_id === school.id);
              const activeCount   = schoolEvents.filter(e => e.is_active).length;
              const isExpanded    = expandedSchool === school.id;

              return (
                <div key={school.id}>
                  <button
                    onClick={() => setExpandedSchool(isExpanded ? null : school.id)}
                    className="w-full text-left hover:bg-slate-50 transition-colors">
                    <div className="flex items-center gap-4 px-6 py-4">
                      <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-sky-400 to-sky-600 flex items-center justify-center text-white font-bold flex-shrink-0">
                        {(school.name || '?')[0].toUpperCase()}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <p className="font-bold text-slate-900">{school.name}</p>
                          {activeCount > 0 && (
                            <span className="flex items-center gap-1 text-xs text-emerald-600 font-semibold bg-emerald-50 px-2 py-0.5 rounded-full">
                              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse inline-block"/> {activeCount} live
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-slate-400">{organisers[0]?.email || 'No organiser'}</p>
                      </div>
                      <div className="hidden md:flex items-center gap-6 text-sm">
                        <div className="text-center"><p className="font-bold text-slate-700">{studentCount}</p><p className="text-xs text-slate-400">students</p></div>
                        <div className="text-center"><p className="font-bold text-slate-700">{schoolEvents.length}</p><p className="text-xs text-slate-400">events</p></div>
                        <div className="text-center"><p className="font-bold text-slate-700">{schoolUsers.length}</p><p className="text-xs text-slate-400">users</p></div>
                      </div>
                      <ChevronDown size={16} className={`text-slate-400 transition-transform flex-shrink-0 ${isExpanded ? 'rotate-180' : ''}`}/>
                    </div>
                  </button>

                  {isExpanded && (
                    <div className="px-6 pb-5 bg-slate-50 border-t border-slate-100">
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-4">
                        {/* Users */}
                        <div>
                          <p className="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-2">Users</p>
                          <div className="space-y-2">
                            {schoolUsers.length === 0 ? (
                              <p className="text-sm text-slate-400 italic">No users yet</p>
                            ) : schoolUsers.map(u => (
                              <div key={u.id} className="flex items-center gap-2.5 bg-white rounded-xl px-3 py-2 border border-slate-100">
                                <div className="w-7 h-7 rounded-lg bg-blue-100 flex items-center justify-center text-blue-600 font-bold text-xs flex-shrink-0">
                                  {(u.first_name || '?')[0].toUpperCase()}
                                </div>
                                <div className="flex-1 min-w-0">
                                  <p className="text-sm font-semibold text-slate-800 truncate">{u.first_name} {u.last_name}</p>
                                  <p className="text-xs text-slate-400 truncate">{u.email}</p>
                                </div>
                                <Badge color={u.role === 'organiser' ? 'blue' : u.role === 'super_admin' ? 'purple' : 'slate'}>{u.role}</Badge>
                              </div>
                            ))}
                          </div>
                        </div>
                        {/* Events */}
                        <div>
                          <p className="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-2">Events</p>
                          <div className="space-y-2">
                            {schoolEvents.length === 0 ? (
                              <p className="text-sm text-slate-400 italic">No events yet</p>
                            ) : schoolEvents.slice(0, 5).map(ev => (
                              <div key={ev.id} className="flex items-center justify-between bg-white rounded-xl px-3 py-2 border border-slate-100">
                                <div>
                                  <p className="text-sm font-semibold text-slate-800">{ev.name}</p>
                                  <p className="text-xs text-slate-400">{ev.event_date}</p>
                                </div>
                                <Badge color={ev.is_active ? 'emerald' : 'slate'}>{ev.is_active ? 'Live' : 'Archived'}</Badge>
                              </div>
                            ))}
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </Card>
      )}
    </div>
  );
};

// ==========================================
// 15. LOGIN VIEW
// ==========================================

const LoginView = ({ onLogin, onNavigate }) => {
  const [email, setEmail]       = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading]   = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [legalModal, setLegalModal] = useState(null); // 'privacy' | 'terms' | null

  const handleSubmit = async (e) => {
    e.preventDefault(); setLoading(true); setErrorMsg('');
    try {
      const { data: auth, error: authErr } = await supabase.auth.signInWithPassword({ email, password });
      if (authErr) throw authErr;
      const { data: userData, error: userErr } = await supabase.from('users').select('*').eq('id', auth.user.id).single();
      if (userErr) throw userErr;
      onLogin(userData);
    } catch (err) { setErrorMsg(err.message || 'Authentication failed. Please check your credentials.'); } finally { setLoading(false); }
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-900 via-blue-950 to-slate-900 flex flex-col items-center justify-center p-4">
      <div className="max-w-md w-full">
        <div className="text-center mb-8">
          <div className="flex justify-center mb-4">
            <img src="/favicon.svg" width="96" height="96" alt="SportsDay Pro" className="rounded-full shadow-lg shadow-sky-900/50"/>
          </div>
          <h1 className="text-3xl font-black text-white">SportsDay Pro</h1>
          <p className="text-slate-400 mt-2 text-sm">Run your school sports day with confidence</p>
        </div>
        <div className="bg-white rounded-2xl shadow-2xl p-6 space-y-4">
          <form onSubmit={handleSubmit} className="space-y-4">
            {errorMsg && (
              <div className="bg-red-50 text-red-700 p-3 rounded-xl text-sm flex items-center gap-2 border border-red-100">
                <AlertCircle size={16} className="shrink-0"/> {errorMsg}
              </div>
            )}
            <div>
              <label className="block text-sm font-semibold text-slate-700 mb-1.5">Email Address</label>
              <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)}
                className="w-full px-4 py-2.5 border border-slate-200 rounded-xl focus:ring-2 focus:ring-sky-400 focus:border-transparent outline-none text-sm bg-slate-50 focus:bg-white transition-colors"
                placeholder="you@school.edu"/>
            </div>
            <div>
              <label className="block text-sm font-semibold text-slate-700 mb-1.5">Password</label>
              <input type="password" required value={password} onChange={(e) => setPassword(e.target.value)}
                className="w-full px-4 py-2.5 border border-slate-200 rounded-xl focus:ring-2 focus:ring-sky-400 focus:border-transparent outline-none text-sm bg-slate-50 focus:bg-white transition-colors"
                placeholder="••••••••"/>
            </div>
            <Button type="submit" className="w-full justify-center !py-3" disabled={loading}>
              {loading ? <Loader2 className="animate-spin" size={18}/> : 'Sign In Securely'}
            </Button>
          </form>
          <div className="relative my-2"><div className="absolute inset-0 flex items-center"><div className="w-full border-t border-slate-100"/></div><div className="relative flex justify-center"><span className="bg-white px-3 text-xs text-slate-400 font-medium">OR</span></div></div>
          <div className="grid grid-cols-1 gap-3">
            <button onClick={() => onNavigate('parent')}
              className="flex items-center justify-center gap-2 p-3 rounded-xl bg-slate-50 hover:bg-slate-100 text-slate-600 font-semibold text-sm transition-colors border border-slate-200">
              <Smartphone size={16}/> Parent Portal
            </button>
          </div>
          <p className="text-center text-xs text-slate-400 pt-2">
            By using SportsDay Pro you agree to our{' '}
            <button onClick={() => setLegalModal('terms')} className="underline hover:text-slate-600 transition-colors">Terms of Service</button>
            {' '}and{' '}
            <button onClick={() => setLegalModal('privacy')} className="underline hover:text-slate-600 transition-colors">Privacy Policy</button>
          </p>
        </div>
      </div>

      {/* Legal modals */}
      {legalModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60" onClick={() => setLegalModal(null)}>
          <div className="bg-white rounded-2xl shadow-2xl max-w-lg w-full max-h-[80vh] flex flex-col" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between p-5 border-b border-slate-100">
              <h2 className="font-bold text-slate-900 text-lg">{legalModal === 'privacy' ? 'Privacy Policy' : 'Terms of Service'}</h2>
              <button onClick={() => setLegalModal(null)} className="text-slate-400 hover:text-slate-700 transition-colors"><X size={20}/></button>
            </div>
            <div className="overflow-y-auto p-5 text-sm text-slate-600 space-y-4 leading-relaxed">
              {legalModal === 'privacy' ? (
                <>
                  <p className="text-xs text-slate-400">Last updated: October 2026</p>
                  <h3 className="font-semibold text-slate-800">1. Who we are</h3>
                  <p>SportsDay Pro is a school sports day management platform operated in South Africa. We are committed to protecting personal information in accordance with the Protection of Personal Information Act, 2013 (POPIA).</p>
                  <h3 className="font-semibold text-slate-800">2. What information we collect</h3>
                  <p>We collect and process the following personal information:</p>
                  <ul className="list-disc pl-5 space-y-1">
                    <li><strong>School staff:</strong> name, email address, role</li>
                    <li><strong>Students:</strong> first name, last name, class, age group, gender, house</li>
                    <li><strong>Event data:</strong> scores, results, and records linked to student identifiers</li>
                  </ul>
                  <h3 className="font-semibold text-slate-800">3. Purpose of processing</h3>
                  <p>Personal information is collected solely to facilitate the running of school sports day events — including scoring, results, and parent-facing live standings. We do not use student data for marketing or share it with third parties.</p>
                  <h3 className="font-semibold text-slate-800">4. Data storage and security</h3>
                  <p>All data is stored securely on Supabase infrastructure with row-level security policies. Access is restricted by school and role. Student data is visible only to authorised staff at the same school.</p>
                  <h3 className="font-semibold text-slate-800">5. Retention and deletion</h3>
                  <p>Schools may delete student records at any time via the Directory. When a student is removed, all associated event results and trial results are permanently deleted alongside the student record. This satisfies POPIA right-to-erasure requests.</p>
                  <h3 className="font-semibold text-slate-800">6. Your rights under POPIA</h3>
                  <p>You have the right to access, correct, or request deletion of personal information we hold. Contact your school organiser or reach us at the address on your school's subscription to exercise these rights.</p>
                  <h3 className="font-semibold text-slate-800">7. Responsible party</h3>
                  <p>The responsible party for POPIA purposes is the subscribing school. SportsDay Pro acts as an operator processing data on the school's behalf.</p>
                </>
              ) : (
                <>
                  <p className="text-xs text-slate-400">Last updated: October 2026</p>
                  <h3 className="font-semibold text-slate-800">1. Acceptance</h3>
                  <p>By registering a school or using SportsDay Pro, you agree to these Terms of Service. If you do not agree, do not use the platform.</p>
                  <h3 className="font-semibold text-slate-800">2. Use of the platform</h3>
                  <p>SportsDay Pro is licensed for use by schools to manage sports day events. You may not use the platform for any unlawful purpose or share access credentials with parties outside your school.</p>
                  <h3 className="font-semibold text-slate-800">3. School responsibility</h3>
                  <p>The school organiser is responsible for ensuring that student data uploaded to the platform is accurate and that consent has been obtained where required by POPIA. SportsDay Pro is not liable for data uploaded by schools.</p>
                  <h3 className="font-semibold text-slate-800">4. Acceptable use</h3>
                  <p>You agree not to attempt to access data belonging to other schools, reverse engineer the platform, or use automated tools to extract data.</p>
                  <h3 className="font-semibold text-slate-800">5. Availability</h3>
                  <p>We aim for high availability but do not guarantee uninterrupted access. We are not liable for losses arising from downtime, especially during live events.</p>
                  <h3 className="font-semibold text-slate-800">6. Termination</h3>
                  <p>We reserve the right to suspend or terminate access for schools that violate these terms. Schools may cancel their subscription at any time; data will be retained for 30 days after cancellation then permanently deleted.</p>
                  <h3 className="font-semibold text-slate-800">7. Governing law</h3>
                  <p>These terms are governed by the laws of the Republic of South Africa.</p>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

// ==========================================
// 14. ROOT APP + ROUTER
// FIX: Session persistence on page load
// FIX: Mobile nav for organiser portal
// FIX: Print CSS injected via <style> tag
// ==========================================

// Grouped nav — sections make it clear what belongs to setup vs event day vs results
const ORGANISER_NAV_GROUPS = [
  {
    label: 'Overview',
    items: [
      { view: 'dashboard', icon: Activity, label: 'Dashboard' },
    ],
  },
  {
    label: 'Setup',
    items: [
      { view: 'planning',   icon: Settings,      label: 'Planning'   },
      { view: 'students',   icon: Users,         label: 'Directory'  },
      { view: 'houses',     icon: Palette,       label: 'Houses'     },
      { view: 'trials',     icon: ClipboardList, label: 'Trials'     },
      { view: 'checklist',  icon: CheckCircle2,  label: 'Checklist'  },
      { view: 'athletes',   icon: Trophy,        label: 'Athletes'   },
    ],
  },
  {
    label: 'Event day',
    items: [
      { view: 'standings', icon: Trophy,      label: 'Live standings' },
      { view: 'trophies',  icon: Award,       label: 'Trophies'       },
      { view: 'flags',     icon: AlertCircle, label: 'Staff flags'    },
    ],
  },
  // Records board (historical_records) hidden for sports day 2026 — it isn't the Planning records list,
  // and its "Clear all" also deletes event_records. Route #/organiser/records still exists.
  // {
  //   label: 'Results',
  //   items: [
  //     { view: 'records', icon: Medal, label: 'Records' },
  //   ],
  // },
];
// Flat list kept for any code that still iterates all nav items
const ORGANISER_NAV = ORGANISER_NAV_GROUPS.flatMap(g => g.items);

// Hash routing — maps URL hash ↔ app route/view
const VIEW_TO_HASH = {
  'dashboard':   '#/organiser',
  'planning':    '#/organiser/planning',
  'trials':      '#/organiser/trials',
  'students':    '#/organiser/directory',
  'houses':      '#/organiser/houses',
  'standings':   '#/organiser/standings',
  'trophies':    '#/organiser/trophies',
  'records':     '#/organiser/records',
  'flags':       '#/organiser/flags',
  'checklist':   '#/organiser/checklist',
  'athletes':    '#/organiser/athletes',
};
const HASH_TO_NAV = {
  '#/organiser':           { route: 'organiser-dashboard', view: 'dashboard' },
  '#/organiser/planning':  { route: 'organiser-dashboard', view: 'planning'  },
  '#/organiser/trials':    { route: 'organiser-dashboard', view: 'trials'    },
  '#/organiser/directory': { route: 'organiser-dashboard', view: 'students'  },
  '#/organiser/houses':    { route: 'organiser-dashboard', view: 'houses'    },
  '#/organiser/standings': { route: 'organiser-dashboard', view: 'standings' },
  '#/organiser/trophies':  { route: 'organiser-dashboard', view: 'trophies'  },
  '#/organiser/records':   { route: 'organiser-dashboard', view: 'records'   },
  '#/organiser/flags':      { route: 'organiser-dashboard', view: 'flags'      },
  '#/organiser/checklist':  { route: 'organiser-dashboard', view: 'checklist'  },
  '#/organiser/athletes':   { route: 'organiser-dashboard', view: 'athletes'   },
  '#/staff':               { route: 'staff-dashboard',     view: null           },
  '#/admin':               { route: 'super-admin',         view: null           },
  '#/parent':              { route: 'parent',              view: null           },
  '#/register':            { route: 'register',            view: null           },
};

export default function App() {
  const [user, setUser]                   = useState(null);
  const [currentRoute, setCurrentRoute]   = useState('login');
  const [organiserView, setOrganiserView] = useState('dashboard');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [toastConfig, setToastConfig]     = useState(null);
  const [sessionChecked, setSessionChecked] = useState(false);
  const [darkMode, setDarkMode]           = useState(() => localStorage.getItem('sdp-dark') === 'true');
  const [showChangePw, setShowChangePw]   = useState(false);
  // Staff laptops are small: the staff sidebar can collapse to icons (remembered per device)
  const [staffNavCollapsed, setStaffNavCollapsed] = useState(() => { try { return localStorage.getItem('sdp-staff-nav') === 'collapsed'; } catch { return false; } });
  const toggleStaffNav = () => setStaffNavCollapsed(c => {
    try { localStorage.setItem('sdp-staff-nav', c ? 'open' : 'collapsed'); } catch { /* storage unavailable */ }
    return !c;
  });
  const [openFlagCount, setOpenFlagCount] = useState(0);

  useEffect(() => {
    if (darkMode) { document.documentElement.classList.add('dark'); }
    else          { document.documentElement.classList.remove('dark'); }
    localStorage.setItem('sdp-dark', darkMode);
  }, [darkMode]);

  // Sync hash → URL whenever route/view changes
  useEffect(() => {
    if (currentRoute === 'organiser-dashboard') {
      window.location.hash = VIEW_TO_HASH[organiserView] || '#/organiser';
    } else if (currentRoute === 'staff-dashboard') {
      window.location.hash = '#/staff';
    } else if (currentRoute === 'super-admin') {
      window.location.hash = '#/admin';
    } else if (currentRoute === 'parent') {
      window.location.hash = '#/parent';
    } else if (currentRoute === 'register') {
      window.location.hash = '#/register';
    } else {
      window.location.hash = '';
    }
  }, [currentRoute, organiserView]);

  // FIX: Restore session on page reload, then apply hash routing
  useEffect(() => {
    const checkSession = async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (session) {
          const { data: userData } = await supabase.from('users').select('*').eq('id', session.user.id).single();
          if (userData) {
            setUser(userData);
            const isAdmin = ['organiser', 'super_admin'].includes(userData.role);
            // Try to restore the hash-encoded view
            const nav = HASH_TO_NAV[window.location.hash];
            const isSA = userData.role === 'super_admin';
            if (nav && ((isAdmin && nav.route !== 'staff-dashboard' && (nav.route !== 'super-admin' || isSA)) || (!isAdmin && nav.route === 'staff-dashboard'))) {
              setCurrentRoute(nav.route);
              if (nav.view) setOrganiserView(nav.view);
            } else {
              setCurrentRoute(isAdmin ? 'organiser-dashboard' : 'staff-dashboard');
            }
          }
        }
      } catch (e) {
        // No valid session — stay on login screen
      } finally {
        setSessionChecked(true);
      }
    };
    checkSession();
  }, []);

  // Poll open flag count so sidebar badge stays current
  useEffect(() => {
    if (!user || !['organiser', 'super_admin'].includes(user.role)) return;
    const fetchFlagCount = async () => {
      const { count } = await supabase.from('event_flags').select('id', { count: 'exact', head: true })
        .eq('school_id', user.school_id).eq('status', 'open');
      setOpenFlagCount(count || 0);
    };
    fetchFlagCount();
    const interval = setInterval(fetchFlagCount, 30000);
    return () => clearInterval(interval);
  }, [user]);

  const showToast = (msg, type = 'success') => {
    setToastConfig({ msg, type });
    setTimeout(() => setToastConfig(null), 3000);
  };

  const handleLogin = (userData) => {
    setUser(userData);
    setOrganiserView('dashboard');
    const isAdmin = ['organiser', 'super_admin'].includes(userData.role);
    setCurrentRoute(isAdmin ? 'organiser-dashboard' : 'staff-dashboard');
  };

  const handleLogout = async () => {
    await supabase.auth.signOut();
    setUser(null);
    setCurrentRoute('login');
    window.location.hash = '';
  };

  // Don't render until we've checked for an existing session to prevent a flash of login screen
  if (!sessionChecked) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center">
        <Loader2 className="animate-spin text-sky-500" size={36}/>
      </div>
    );
  }

  const isSuperAdmin = user?.role === 'super_admin';

  const NavItems = ({ onNavigate }) => (
    <>
      {ORGANISER_NAV_GROUPS.map(({ label: groupLabel, items }) => (
        <div key={groupLabel} className="mb-3">
          <p className="px-3 mb-1 text-[10px] font-semibold uppercase tracking-widest text-slate-400 dark:text-slate-500">{groupLabel}</p>
          {items.map(({ view, icon: Icon, label }) => {
            const isActive = organiserView === view;
            return (
              <button key={view}
                onClick={() => { setOrganiserView(view); if (onNavigate) onNavigate(); }}
                className={`w-full px-3 py-2.5 rounded-xl flex items-center gap-3 transition-all text-sm font-medium ${
                  isActive
                    ? 'bg-gradient-to-r from-sky-500 to-sky-400 text-white font-semibold shadow-md shadow-sky-200 dark:shadow-sky-900/50'
                    : 'text-slate-500 dark:text-slate-400 hover:bg-slate-100/80 dark:hover:bg-slate-800 hover:text-slate-800 dark:hover:text-slate-200'
                }`}>
                <Icon size={18}/> {label}
                {view === 'flags' && openFlagCount > 0 && (
                  <span className="ml-auto bg-red-500 text-white text-xs font-bold px-1.5 py-0.5 rounded-full leading-none">{openFlagCount}</span>
                )}
                {isActive && !(view === 'flags' && openFlagCount > 0) && <div className="ml-auto w-1.5 h-1.5 rounded-full bg-white/80"/>}
              </button>
            );
          })}
        </div>
      ))}
      {isSuperAdmin && (
        <button
          onClick={() => { setCurrentRoute('super-admin'); if (onNavigate) onNavigate(); }}
          className="w-full px-3 py-2.5 rounded-xl flex items-center gap-3 transition-all text-sm font-medium text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700 hover:text-slate-800 dark:hover:text-slate-200 mt-2 pt-4 border-t border-slate-200 dark:border-slate-700">
          <Shield size={18}/> Super Admin
        </button>
      )}
    </>
  );

  return (
    <>
      {/* FIX: Print styles injected directly so they work without a separate stylesheet */}
      <style>{`
        @media print {
          * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
          @page { size: A4 portrait; margin: 16mm 14mm; }
          body { background: white !important; color: black !important; font-family: system-ui, sans-serif; }
          .hide-on-print   { display: none !important; }
          .print-header    { display: block !important; }
          .print-only      { display: block !important; }
          .screen-only     { display: none !important; }
          .print-full-width { width: 100% !important; max-width: 100% !important; }
          .print-container { padding: 0 !important; }
          aside, nav       { display: none !important; }
          .print-page-break { page-break-before: always; }
          .print-avoid-break { page-break-inside: avoid; }
        }
        .print-only { display: none; }
      `}</style>

      <Toast toast={toastConfig}/>

      {currentRoute === 'login'    && <ErrorBoundary context="login"><LoginView onLogin={handleLogin} onNavigate={setCurrentRoute}/></ErrorBoundary>}
      {currentRoute === 'parent'   && <ErrorBoundary context="parent portal"><ParentPortal onNavigate={setCurrentRoute}/></ErrorBoundary>}
      {currentRoute === 'register' && <ErrorBoundary context="registration"><SchoolRegistration onSuccess={handleLogin} onBack={() => setCurrentRoute('login')}/></ErrorBoundary>}
      {currentRoute === 'super-admin' && user && isSuperAdmin && (
        <div className="min-h-screen bg-gradient-to-br from-sky-100 via-blue-50 to-indigo-100 dark:from-slate-950 dark:via-slate-900 dark:to-slate-950 flex">
          <aside className="w-56 bg-white/70 dark:bg-slate-900/80 backdrop-blur-xl flex-col hidden md:flex flex-shrink-0 border-r border-slate-200/60 dark:border-slate-700/60 shadow-sm">
            <div className="p-5 border-b border-slate-200/60">
              <div className="flex items-center gap-2.5">
                <img src="/favicon.svg" width="32" height="32" alt="SportsDay Pro"/>
                <span className="font-bold text-slate-800 text-base tracking-tight">SportsDay Pro</span>
              </div>
            </div>
            <nav className="flex-1 p-3 space-y-1">
              <button onClick={() => setCurrentRoute('organiser-dashboard')} className="w-full px-3 py-2.5 rounded-xl flex items-center gap-3 text-slate-500 hover:bg-slate-100 hover:text-slate-800 text-sm font-medium transition-all">
                <ArrowLeft size={18}/> Back to Dashboard
              </button>
            </nav>
            <div className="p-3 border-t border-slate-200">
              <button onClick={handleLogout} className="w-full flex items-center gap-3 px-3 py-2.5 hover:bg-slate-100 rounded-xl text-slate-500 hover:text-red-500 text-sm font-medium transition-colors">
                <LogOut size={16}/> Sign Out
              </button>
            </div>
          </aside>
          <main className="flex-1 overflow-y-auto">
            <div className="p-4 md:p-8 max-w-6xl mx-auto">
              <SuperAdminPanel user={user} onBack={() => setCurrentRoute('organiser-dashboard')}/>
            </div>
          </main>
        </div>
      )}

      {/* ---- ORGANISER DASHBOARD ---- */}
      {currentRoute === 'organiser-dashboard' && ['organiser', 'super_admin'].includes(user?.role) && (
        <div className="min-h-screen bg-gradient-to-br from-sky-100 via-blue-50 to-indigo-100 dark:from-slate-950 dark:via-slate-900 dark:to-slate-950 flex">
          {/* Mobile nav overlay */}
          {mobileNavOpen && (
            <div className="fixed inset-0 z-50 md:hidden" onClick={() => setMobileNavOpen(false)}>
              <div className="absolute inset-0 bg-black/40"/>
              <aside className="absolute left-0 top-0 bottom-0 w-64 bg-white/90 dark:bg-slate-900/90 backdrop-blur-xl flex flex-col shadow-2xl" onClick={e => e.stopPropagation()}>
                <div className="p-5 border-b border-slate-200/60 flex items-center justify-between">
                  <div className="flex items-center gap-2"><img src="/favicon.svg" width="32" height="32" alt="SportsDay Pro"/><span className="font-bold text-slate-800">SportsDay Pro</span></div>
                  <button onClick={() => setMobileNavOpen(false)} className="text-slate-400 hover:text-slate-700 p-1"><X size={20}/></button>
                </div>
                <nav className="flex-1 p-3 space-y-1">
                  <NavItems onNavigate={() => setMobileNavOpen(false)}/>
                </nav>
                <div className="p-3 border-t border-slate-200">
                  <button onClick={handleLogout} className="w-full flex items-center gap-3 px-3 py-2.5 hover:bg-red-50 rounded-xl text-slate-500 hover:text-red-500 text-sm font-medium transition-colors"><LogOut size={16}/> Sign Out</button>
                </div>
              </aside>
            </div>
          )}

          {/* Desktop sidebar */}
          <aside className="w-56 bg-white/70 dark:bg-slate-900/80 backdrop-blur-xl flex-col hidden md:flex hide-on-print flex-shrink-0 border-r border-slate-200/60 dark:border-slate-700/60 shadow-sm">
            <div className="p-5 border-b border-slate-200/60 dark:border-slate-700/60">
              <div className="flex items-center gap-2.5">
                <img src="/favicon.svg" width="32" height="32" alt="SportsDay Pro"/>
                <span className="font-bold text-slate-800 dark:text-white text-base tracking-tight">SportsDay Pro</span>
              </div>
              <div className="mt-1.5 text-xs uppercase tracking-widest text-slate-400 dark:text-slate-500 font-semibold">{user.role} Portal</div>
            </div>
            <nav className="flex-1 p-3 space-y-0.5"><NavItems/></nav>
            <div className="p-3 border-t border-slate-200/60 dark:border-slate-700/60">
              <button onClick={() => setDarkMode(d => !d)}
                className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700 hover:text-slate-800 dark:hover:text-slate-200 text-sm font-medium transition-colors mb-1">
                {darkMode ? <Sun size={16}/> : <Moon size={16}/>}
                {darkMode ? 'Light Mode' : 'Dark Mode'}
              </button>
              <div className="flex items-center gap-2.5 px-3 py-2 mb-1">
                <div className="w-8 h-8 rounded-full bg-sky-100 dark:bg-sky-900/40 flex items-center justify-center text-sky-600 dark:text-sky-400 text-sm font-bold flex-shrink-0">
                  {(user.first_name || '?')[0].toUpperCase()}
                </div>
                <div className="min-w-0">
                  <p className="text-slate-800 dark:text-slate-200 text-sm font-semibold truncate">{user.first_name}</p>
                  <p className="text-slate-400 text-xs truncate">{user.email}</p>
                </div>
              </div>
              <button onClick={handleLogout} className="w-full flex items-center gap-3 px-3 py-2.5 hover:bg-red-50 dark:hover:bg-red-900/20 rounded-xl transition-colors text-slate-500 dark:text-slate-400 hover:text-red-500 text-sm font-medium">
                <LogOut size={16}/> Sign Out
              </button>
            </div>
          </aside>

          <main className="flex-1 overflow-y-auto min-w-0">
            {/* Mobile header */}
            <div className="md:hidden bg-white dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700 p-4 flex justify-between items-center hide-on-print">
              <div className="flex items-center gap-2"><img src="/favicon.svg" width="32" height="32" alt="SportsDay Pro"/><span className="font-bold text-slate-800">SportsDay Pro</span></div>
              <div className="flex items-center gap-1">
                <button onClick={() => setMobileNavOpen(true)} className="p-2 text-slate-500 hover:text-slate-800"><Menu size={22}/></button>
                <button onClick={handleLogout} className="p-2 text-slate-500 hover:text-red-500"><LogOut size={20}/></button>
              </div>
            </div>
            <div className="p-4 md:p-8 max-w-6xl mx-auto relative print-container">
              <ErrorBoundary context="organiser dashboard"><OrganiserDashboard user={user} currentView={organiserView} setCurrentView={setOrganiserView} showToast={showToast} onFlagsChange={setOpenFlagCount}/></ErrorBoundary>
            </div>
          </main>
        </div>
      )}

      {/* ---- STAFF DASHBOARD ---- */}
      {currentRoute === 'staff-dashboard' && user && (
        <div className="min-h-screen bg-gradient-to-br from-sky-100 via-blue-50 to-indigo-100 dark:from-slate-950 dark:via-slate-900 dark:to-slate-950 flex">
          {staffNavCollapsed ? (
            <aside className="w-14 bg-white/70 dark:bg-slate-900/80 backdrop-blur-xl flex-col items-center hidden md:flex hide-on-print flex-shrink-0 border-r border-slate-200/60 dark:border-slate-700/60 shadow-sm py-3 gap-1">
              <button onClick={toggleStaffNav} title="Expand menu" className="p-2 rounded-xl text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-700 dark:text-slate-400"><ChevronRight size={18}/></button>
              <img src="/favicon.svg" width="28" height="28" alt="SportsDay Pro" className="my-2"/>
              <div title="Dashboard" className="p-2 rounded-xl bg-gradient-to-r from-sky-500 to-sky-400 text-white shadow-md"><Activity size={18}/></div>
              <div className="flex-1"/>
              <button onClick={() => setDarkMode(d => !d)} title={darkMode ? 'Light Mode' : 'Dark Mode'} className="p-2 rounded-xl text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700">{darkMode ? <Sun size={16}/> : <Moon size={16}/>}</button>
              <button onClick={() => setShowChangePw(true)} title="Change Password" className="p-2 rounded-xl text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700"><Key size={16}/></button>
              <button onClick={handleLogout} title="Sign Out" className="p-2 rounded-xl text-slate-500 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20"><LogOut size={16}/></button>
            </aside>
          ) : (
          <aside className="w-56 bg-white/70 dark:bg-slate-900/80 backdrop-blur-xl flex-col hidden md:flex hide-on-print flex-shrink-0 border-r border-slate-200/60 dark:border-slate-700/60 shadow-sm">
            <div className="p-5 border-b border-slate-200/60 dark:border-slate-700/60">
              <div className="flex items-center gap-2.5">
                <img src="/favicon.svg" width="32" height="32" alt="SportsDay Pro"/>
                <span className="font-bold text-slate-800 dark:text-white text-base tracking-tight">SportsDay Pro</span>
                <button onClick={toggleStaffNav} title="Collapse menu" className="ml-auto p-1 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 dark:hover:text-slate-200"><ChevronLeft size={18}/></button>
              </div>
              <div className="mt-1.5 text-xs uppercase tracking-widest text-slate-400 dark:text-slate-500 font-semibold">{user.role} Portal</div>
            </div>
            <nav className="flex-1 p-3 space-y-0.5">
              <div className="px-3 py-2.5 rounded-xl flex items-center gap-3 bg-gradient-to-r from-sky-500 to-sky-400 text-white font-semibold shadow-md shadow-sky-200 dark:shadow-sky-900/50 text-sm"><Activity size={18}/> Dashboard <div className="ml-auto w-1.5 h-1.5 rounded-full bg-white/70"/></div>
            </nav>
            <div className="p-3 border-t border-slate-200 dark:border-slate-700">
              <button onClick={() => setDarkMode(d => !d)}
                className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700 hover:text-slate-800 dark:hover:text-slate-200 text-sm font-medium transition-colors mb-1">
                {darkMode ? <Sun size={16}/> : <Moon size={16}/>}
                {darkMode ? 'Light Mode' : 'Dark Mode'}
              </button>
              <div className="flex items-center gap-2.5 px-3 py-2 mb-1">
                <div className="w-8 h-8 rounded-full bg-sky-100 dark:bg-sky-900 flex items-center justify-center text-sky-600 dark:text-sky-400 text-sm font-bold flex-shrink-0">{(user.first_name || '?')[0].toUpperCase()}</div>
                <div className="min-w-0"><p className="text-slate-800 dark:text-white text-sm font-semibold truncate">{user.first_name}</p><p className="text-slate-400 text-xs truncate">{user.email}</p></div>
              </div>
              <button onClick={() => setShowChangePw(true)}
                className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700 hover:text-slate-800 dark:hover:text-slate-200 text-sm font-medium transition-colors mb-1">
                <Key size={16}/> Change Password
              </button>
              <button onClick={handleLogout} className="w-full flex items-center gap-3 px-3 py-2.5 hover:bg-red-50 dark:hover:bg-red-900/20 rounded-xl transition-colors text-slate-500 hover:text-red-500 text-sm font-medium"><LogOut size={16}/> Sign Out</button>
            </div>
          </aside>
          )}
          {showChangePw && (
            <ChangePasswordModal onClose={() => setShowChangePw(false)} showToast={showToast}/>
          )}
          <main className="flex-1 overflow-y-auto min-w-0">
            <div className="md:hidden bg-white dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700 p-4 flex justify-between items-center hide-on-print">
              <div className="flex items-center gap-2"><img src="/favicon.svg" width="32" height="32" alt="SportsDay Pro"/><span className="font-bold text-slate-800 dark:text-white">SportsDay Pro</span></div>
              <div className="flex items-center gap-1">
                <button onClick={() => setShowChangePw(true)} className="p-2 text-slate-500 dark:text-slate-400 hover:text-sky-600" title="Change Password"><Key size={18}/></button>
                <button onClick={handleLogout} className="p-2 text-slate-500 hover:text-red-500"><LogOut size={20}/></button>
              </div>
            </div>
            <div className="p-3 md:px-6 md:py-5 max-w-screen-2xl mx-auto relative print-container">
              <ErrorBoundary context="staff dashboard"><StaffDashboard user={user} showToast={showToast}/></ErrorBoundary>
            </div>
          </main>
        </div>
      )}
    </>
  );
}
