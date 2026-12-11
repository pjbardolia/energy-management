import { useState, useEffect, useCallback } from "react";
import {
  AreaChart, Area,
  LineChart, Line,
  BarChart, Bar, Cell,
  XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer,
} from "recharts";

/* ═══════════════════════════════════════════════════════════════
   BRAND & CONFIG
═══════════════════════════════════════════════════════════════ */
const C = {
  red:      "#E31837",
  redDk:    "#B8001E",
  white:    "#FFFFFF",
  bg:       "#F4F4F4",
  border:   "#E8E8E8",
  text:     "#111111",
  muted:    "#888888",
  running:  "#16A34A",
  stopped:  "#9CA3AF",
  amber:    "#D97706",   // stale tile footer and fleet banner
};
const POLL_MS  = 10_000;
// In dev the Vite proxy forwards /api → http://165.22.247.235/api (nginx strips the /api prefix).
// In production the built bundle talks directly to the API server.
const API_BASE = "/api";

/* ═══════════════════════════════════════════════════════════════
   MACHINE MASTER DATA
   (matches DB: machine.id, machine_component_instance.id, slave)
═══════════════════════════════════════════════════════════════ */
const MACHINES = [
  { id:3,  name:"Jet 33", cid:4,  model:"Yaskawa F7",     slave:1  },
  { id:4,  name:"Jet 32", cid:5,  model:"INVT CHF100A",   slave:2  },
  { id:5,  name:"Jet 16", cid:6,  model:"Yaskawa A1000",  slave:3  },
  { id:6,  name:"Jet 01", cid:7,  model:"INVT CHF100A",   slave:4  },
  { id:7,  name:"Jet 02", cid:8,  model:"INVT CHF100A",   slave:5  },
  { id:8,  name:"Jet 03", cid:9,  model:"INVT CHF100A",   slave:6  },
  { id:9,  name:"Jet 04", cid:10, model:"INVT CHF100A",   slave:7  },
  { id:10, name:"Jet 20", cid:11, model:"INVT CHF100A",   slave:8  },
  { id:11, name:"Jet 19", cid:12, model:"Yaskawa V1000",  slave:9  },
  { id:12, name:"Jet 21", cid:13, model:"Yaskawa A1000",  slave:10 },
  { id:13, name:"Jet 26", cid:14, model:"INVT CHF100A",   slave:11 },
  { id:14, name:"Jet 27", cid:15, model:"INVT CHF100A",   slave:12 },
  { id:15, name:"Jet 28", cid:16, model:"INVT CHF100A",   slave:13 },
  { id:16, name:"Jet 29", cid:17, model:"INVT CHF100A",   slave:14 },
  { id:17, name:"Jet 31", cid:18, model:"Delta CP2000",  slave:1  },
  { id:18, name:"Jet 30", cid:19, model:"Delta CP2000",  slave:2  },
  { id:19, name:"Jet 15", cid:20, model:"INVT CHF100A",  slave:3  },
  { id:20, name:"Jet 05", cid:21, model:"INVT CHF100A",  slave:4  },
  { id:21, name:"Jet 06", cid:22, model:"INVT CHF100A",  slave:5  },
  { id:22, name:"Jet 07", cid:23, model:"INVT CHF100A",  slave:6  },
  { id:23, name:"Jet 08", cid:24, model:"INVT CHF100A",  slave:7  },
  { id:24, name:"Jet 22", cid:25, model:"INVT CHF100A",  slave:8  },
  { id:25, name:"Jet 23", cid:26, model:"Yaskawa F7",    slave:9  },
  { id:26, name:"Jet 24", cid:27, model:"Yaskawa F7",    slave:10 },
  { id:27, name:"Jet 25", cid:28, model:"Yaskawa F7",    slave:11 },
];

// Keyed by machine.id — used to recover model/slave_id after live API merges.
const MACHINES_MAP = Object.fromEntries(MACHINES.map(m => [m.id, m]));

/* ═══════════════════════════════════════════════════════════════
   UTILITIES
═══════════════════════════════════════════════════════════════ */
const rnd = (lo, hi, d=2) => parseFloat((Math.random()*(hi-lo)+lo).toFixed(d));

// Format a sensor value safely.
// Returns "—" for null/undefined (tag missing from response).
// Returns the formatted number string for 0 and above.
// Zero is a valid reading (idle VFD) — do not conflate with missing.
const fmt = (val, dec = 1) => {
  if (val === null || val === undefined) return "—";
  return dec === 0 ? Math.round(val).toLocaleString() : parseFloat(val).toFixed(dec);
};

const toIST = (utcStr) => {
  if (!utcStr) return "—";
  try {
    const d = new Date(utcStr.endsWith("Z") ? utcStr : utcStr + "Z");
    return d.toLocaleTimeString("en-IN", {
      timeZone:"Asia/Kolkata", hour:"2-digit",
      minute:"2-digit", second:"2-digit", hour12:true,
    });
  } catch { return "—"; }
};

const nowIST = () =>
  new Date().toLocaleString("en-IN", {
    timeZone:"Asia/Kolkata", day:"2-digit", month:"short",
    hour:"2-digit", minute:"2-digit", second:"2-digit", hour12:true,
  });

const STALE_THRESHOLD_MS = 2 * 60 * 1000;  // 2 min = 12 missed 10 s poll cycles

// A reading is stale if last_updated is older than STALE_THRESHOLD_MS.
// Normalise to UTC before comparison — API timestamps have no Z suffix
// (same pattern as toIST above; without it new Date() parses as local time
// and isStale always returns false for IST users).
function isStale(lastUpdated) {
  if (!lastUpdated) return true;
  const ts = lastUpdated.endsWith("Z") ? lastUpdated : lastUpdated + "Z";
  return (Date.now() - new Date(ts).getTime()) > STALE_THRESHOLD_MS;
}

// Human-readable relative time: "42s ago", "5m ago", "1h 12m ago", "Never".
function lastSeenText(lastUpdated) {
  if (!lastUpdated) return "Never";
  const ts      = lastUpdated.endsWith("Z") ? lastUpdated : lastUpdated + "Z";
  const diffMs  = Date.now() - new Date(ts).getTime();
  const diffSec = Math.floor(diffMs / 1000);
  const diffMin = Math.floor(diffSec / 60);
  const diffHr  = Math.floor(diffMin / 60);
  if (diffSec < 60)  return diffSec + "s ago";
  if (diffMin < 60)  return diffMin + "m ago";
  return diffHr + "h " + (diffMin % 60) + "m ago";
}

// Look up shift runtime for one machine in the shiftRuntime array from
// /runtime/fleet/current-shift — returns null when the machine is not found.
function getMachineRuntime(machineId, shiftRuntime) {
  return shiftRuntime.find(r => r.machine_id === machineId) || null;
}

// Look up shift energy for one machine in the shiftEnergy array from
// /energy/fleet/current-shift — returns null when the machine is not found.
function getMachineEnergy(machineId, shiftEnergy) {
  return shiftEnergy.find(r => r.machine_id === machineId) || null;
}

// Four machine states, priority: STALE > RUNNING > STOPPED > NO_DATA.
// STOPPED VFDs still report real Modbus values (0 Hz, 0 A, ~565 V DC bus)
// so STOPPED must show real fmt() values, not "—".
function getMachineState(machine) {
  if (!machine.last_updated) return 'NO_DATA';
  if (isStale(machine.last_updated)) return 'STALE';
  const freq = machine.tags?.frequency ?? null;
  if (freq === null) return 'NO_DATA';
  if (freq > 0) return 'RUNNING';
  return 'STOPPED';
}

/* ═══════════════════════════════════════════════════════════════
   OFFLINE DEVELOPMENT ONLY
   buildFleet() and buildHistory() generate synthetic data for UI
   work without a backend connection.  They are no longer called in
   production.  Do not remove — useful when iterating on layout
   without a VPN or network.
═══════════════════════════════════════════════════════════════ */
const STOPPED = new Set([7, 12]); // Jet 02 and Jet 21 stopped at night

const buildFleet = () => MACHINES.map(m => {
  const on  = !STOPPED.has(m.id);
  const hz  = on ? rnd(27, 34) : 0;
  return {
    machine_id:            m.id,
    machine_name:          m.name,
    component_instance_id: m.cid,
    model:                 m.model,
    slave_id:              m.slave,
    last_updated: new Date(Date.now() - rnd(0,14000,0)).toISOString().slice(0,19),
    tags: {
      frequency:      on ? hz               : 0,
      current:        on ? rnd(4.5,8.5)     : 0,
      power:          on ? rnd(18,35)       : 0,
      rpm:            on ? Math.round(hz*57.5) : 0,
      torque:         on ? rnd(15,45)       : 0,
      output_voltage: on ? rnd(240,295,1)   : 0,
      dc_voltage:     rnd(555,582,1),
    },
  };
});

const buildHistory = (machineId) => {
  const now = Date.now();
  const on  = !STOPPED.has(machineId);
  return Array.from({length:61}, (_,i) => {
    const t = new Date(now - (60-i)*60_000);
    const label = t.toLocaleTimeString("en-IN",{
      timeZone:"Asia/Kolkata", hour:"2-digit", minute:"2-digit", hour12:false,
    });
    const hz = on ? 27 + Math.sin(i/8)*3 + rnd(-.4,.4) : 0;
    return {
      label,
      frequency:      on ? parseFloat(hz.toFixed(2))                                    : 0,
      current:        on ? parseFloat((6+Math.sin(i/10)*1.5+rnd(-.3,.3)).toFixed(2))   : 0,
      power:          on ? parseFloat((25+Math.sin(i/12)*5+rnd(-1,1)).toFixed(2))      : 0,
      rpm:            on ? Math.round(hz*57.5)                                          : 0,
      output_voltage: on ? parseFloat((265+Math.sin(i/15)*10+rnd(-2,2)).toFixed(1))    : 0,
      dc_voltage:     parseFloat((568+Math.sin(i/20)*8+rnd(-1,1)).toFixed(1)),
      torque:         on ? parseFloat((30+Math.sin(i/9)*8+rnd(-2,2)).toFixed(1))       : 0,
    };
  });
};

/* ═══════════════════════════════════════════════════════════════
   AUTH & API HELPERS
═══════════════════════════════════════════════════════════════ */
const tryLogin = async (email, password) => {
  // Offline dev shortcut — demo@mevion.com does not exist in the production DB:
  // if (email === "demo@mevion.com" && password === "demo") return "DEMO_TOKEN";
  const res = await fetch(`${API_BASE}/login`, {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify({ username: email, password }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || "Invalid credentials");
  }
  return (await res.json()).access_token;
};

// Authenticated fetch wrapper.
// On 401, throws an error with .status=401 so callers can trigger logout.
// On other non-OK responses, throws a descriptive error.
const apiFetch = async (path, token) => {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 401) {
    const err = new Error("Session expired. Please sign in again.");
    err.status = 401;
    throw err;
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.detail || `Server error ${res.status}`);
  }
  return res.json();
};

// Flatten { bucket, tags: { frequency: 30.1, ... } } → { label: "HH:MM:SS", frequency: 30.1, ... }
// so Recharts dataKey={active} continues to work unchanged after the history shape change.
const flattenHistory = (buckets) =>
  (buckets || []).map(d => ({ label: toIST(d.bucket), ...(d.tags || {}) }));

/* ═══════════════════════════════════════════════════════════════
   RUNTIME BAR — shift progress strip shown at the bottom of each tile
═══════════════════════════════════════════════════════════════ */
// runtime is a ShiftRuntimeResponse row from /runtime/fleet/current-shift.
// Hidden until at least 5 minutes of data exist (avoids a misleading 0% bar
// at the very start of a shift).
function RuntimeBar({ runtime }) {
  if (!runtime || runtime.sampled_minutes < 5) return null;
  const pct     = Math.min(runtime.runtime_pct, 100);
  const hours   = Math.floor(runtime.runtime_minutes / 60);
  const minutes = Math.round(runtime.runtime_minutes % 60);
  const label   = hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
  const shift   = runtime.shift === 'day' ? 'Day shift' : 'Night shift';
  return (
    <div style={{ marginTop: 8, marginBottom: 2 }}>
      {/* Track (dark) with red fill proportional to runtime percentage */}
      <div style={{ height: 4, background: '#374151', borderRadius: 2, overflow: 'hidden', marginBottom: 4 }}>
        <div style={{ height: '100%', width: `${pct}%`, background: C.red, borderRadius: 2, transition: 'width 0.5s ease' }} />
      </div>
      <div style={{
        fontSize: 13, color: '#1f2937',
        display: 'flex', justifyContent: 'space-between',
        alignItems: 'baseline',
      }}>
        <span style={{ fontWeight: 700 }}>
          {shift}: <span style={{ fontSize: 15 }}>{label}</span> running
        </span>
        <span style={{ fontWeight: 800, fontSize: 16, color: C.red }}>
          {pct.toFixed(0)}%
        </span>
      </div>
    </div>
  );
}

/* ═══════════════════════════════════════════════════════════════
   STATUS DOT — pulse animation for running machines
═══════════════════════════════════════════════════════════════ */
const Dot = ({on, stale}) => (
  <span style={{position:"relative",display:"inline-flex",width:10,height:10,flexShrink:0}}>
    <span style={{
      position:"absolute",inset:0,borderRadius:"50%",
      background: (!stale && on) ? C.running : C.stopped,
      animation: (!stale && on) ? "dotPulse 2.5s ease-in-out infinite" : "none",
    }}/>
    {(!stale && on) && (
      <span style={{
        position:"absolute",inset:-3,borderRadius:"50%",
        background:C.running, opacity:0,
        animation:"dotRing 2.5s ease-out infinite",
      }}/>
    )}
  </span>
);

/* ═══════════════════════════════════════════════════════════════
   LOGIN PAGE
═══════════════════════════════════════════════════════════════ */
const LoginPage = ({onLogin}) => {
  const [email, setEmail]       = useState("");
  const [pass, setPass]         = useState("");
  const [loading, setLoading]   = useState(false);
  const [error, setError]       = useState("");

  const submit = async () => {
    if (!email || !pass) { setError("Enter your email and password"); return; }
    setError(""); setLoading(true);
    try {
      const tok = await tryLogin(email, pass);
      onLogin(tok);
    } catch(e) {
      setError(e.message || "Login failed");
    } finally { setLoading(false); }
  };

  const INP = {
    width:"100%", padding:"10px 14px",
    border:`1.5px solid ${C.border}`, borderRadius:8,
    fontSize:15, color:C.text, background:C.white,
    fontFamily:"inherit", outline:"none",
    transition:"border-color .15s",
    boxSizing:"border-box",
  };

  return (
    <div style={{
      minHeight:"100vh", background:C.bg,
      display:"flex", flexDirection:"column",
      alignItems:"center", justifyContent:"center",
      fontFamily:"-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif",
      padding:24,
    }}>
      <style>{`
        @keyframes dotPulse{0%,100%{opacity:1}50%{opacity:.5}}
        @keyframes dotRing{0%{transform:scale(1);opacity:.4}100%{transform:scale(2.5);opacity:0}}
        *{box-sizing:border-box}
        .li:focus{border-color:${C.red}!important;box-shadow:0 0 0 3px rgba(227,24,55,.1)!important}
        .lb:hover:not(:disabled){opacity:.88;transform:translateY(-1px)}
        .lb{transition:all .15s ease;cursor:pointer}
        .so:hover{background:${C.bg}!important}
      `}</style>

      {/* Brand mark */}
      <div style={{textAlign:"center",marginBottom:44}}>
        <div style={{display:"flex",alignItems:"center",justifyContent:"center",gap:10,marginBottom:6}}>
          <img src="/mevion-logo.png" style={{height:120, width:"auto"}} alt="mevion"/>
        </div>
        <div style={{fontSize:11,color:C.muted,letterSpacing:4,textTransform:"uppercase"}}>
          Data to Decisions
        </div>
      </div>

      {/* Card */}
      <div style={{
        background:C.white, borderRadius:16,
        padding:"36px 40px", width:"100%", maxWidth:400,
        border:`1px solid ${C.border}`,
        boxShadow:"0 4px 28px rgba(0,0,0,.06)",
      }}>
        <h1 style={{fontSize:20,fontWeight:700,color:C.text,margin:"0 0 4px"}}>Sign in</h1>
        <p style={{fontSize:14,color:C.muted,margin:"0 0 24px"}}>SSPPL Factory Monitor</p>

        {error && (
          <div style={{
            background:"#FFF5F5", border:"1px solid #FECACA",
            borderRadius:8, padding:"10px 14px", marginBottom:18,
            color:C.red, fontSize:13, lineHeight:1.5,
          }}>{error}</div>
        )}

        <div style={{marginBottom:14}}>
          <label style={{fontSize:13,fontWeight:600,color:C.text,display:"block",marginBottom:5}}>Email</label>
          <input className="li" type="email" value={email}
            onChange={e=>setEmail(e.target.value)}
            onKeyDown={e=>e.key==="Enter"&&submit()}
            placeholder="you@ssppl.com" style={INP}/>
        </div>

        <div style={{marginBottom:28}}>
          <label style={{fontSize:13,fontWeight:600,color:C.text,display:"block",marginBottom:5}}>Password</label>
          <input className="li" type="password" value={pass}
            onChange={e=>setPass(e.target.value)}
            onKeyDown={e=>e.key==="Enter"&&submit()}
            placeholder="••••••••" style={INP}/>
        </div>

        <button className="lb" onClick={submit} disabled={loading} style={{
          width:"100%", padding:12, background:C.red,
          color:C.white, border:"none", borderRadius:8,
          fontSize:15, fontWeight:700, letterSpacing:.3,
          opacity: loading ? .7 : 1,
        }}>
          {loading ? "Signing in…" : "Sign in"}
        </button>
      </div>

      <p style={{marginTop:28,fontSize:12,color:C.muted}}>
        Shiv Shakti Prints Pvt Ltd · Surat, Gujarat
      </p>
    </div>
  );
};

/* ═══════════════════════════════════════════════════════════════
   MACHINE TILE
═══════════════════════════════════════════════════════════════ */
const Tile = ({machine, onClick, runtime, energy}) => {
  // getMachineState() encodes four states: STALE > RUNNING > STOPPED > NO_DATA.
  // STOPPED VFDs report real 0 Hz / 0 A / ~565 V — show those values, not dashes.
  const state = getMachineState(machine);
  const [hov, setHov] = useState(false);

  const isRunning    = state === 'RUNNING';
  const isStaleState = state === 'STALE';

  // RUNNING and STOPPED get coloured pill chips; STALE/NO_DATA are plain text.
  const badge = (() => {
    if (state === 'RUNNING') return (
      <span style={{fontSize:10,fontWeight:700,letterSpacing:.5,
        background:"#22c55e",color:"#fff",padding:"1px 6px",borderRadius:4}}>RUNNING</span>
    );
    if (state === 'STOPPED') return (
      <span style={{fontSize:10,fontWeight:700,letterSpacing:.5,
        background:"#6b7280",color:"#fff",padding:"1px 6px",borderRadius:4}}>STOPPED</span>
    );
    if (state === 'STALE') return (
      <span style={{fontSize:10,fontWeight:700,letterSpacing:.5,color:"#9ca3af"}}>STALE</span>
    );
    return (
      <span style={{fontSize:10,fontWeight:700,letterSpacing:.5,color:"#374151"}}>NO DATA</span>
    );
  })();

  return (
    <div
      onClick={onClick}
      onMouseEnter={()=>setHov(true)}
      onMouseLeave={()=>setHov(false)}
      style={{
        background:C.white, borderRadius:12,
        border:`1.5px solid ${hov ? (isRunning ? "rgba(22,163,74,.35)" : C.border) : C.border}`,
        borderLeft:`4px solid ${isRunning ? C.running : C.stopped}`,
        padding:"18px 16px 13px",
        cursor:"pointer",
        transition:"all .14s ease",
        transform: hov ? "translateY(-2px)" : "none",
        boxShadow: hov ? "0 6px 22px rgba(0,0,0,.08)" : "none",
      }}
    >
      {/* Header row */}
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:13}}>
        <div>
          <div style={{fontSize:15,fontWeight:800,color:C.text,letterSpacing:-.3}}>{machine.machine_name}</div>
          <div style={{fontSize:10,color:C.muted,marginTop:2}}>{machine.model}</div>
        </div>
        <div style={{display:"flex",alignItems:"center",gap:5,paddingTop:1}}>
          <Dot on={isRunning} stale={isStaleState}/>
          {badge}
        </div>
      </div>

      {/* Metrics 2×2 (grows to accommodate temperature/pressure when present)
          RUNNING: accent red / C.text values.
          STOPPED: grey values — real zeros, not dashes (VFD is powered, motor idle).
          STALE:   muted last-known values — not dashes (operator needs last reading).
          NO_DATA: dashes. */}
      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"8px 14px",marginBottom:11}}>
        {[
          {label:"Frequency", val:fmt(machine.tags?.frequency),  unit:"Hz", big:true,  accent:true  },
          {label:"Power",     val:fmt(machine.tags?.power),      unit:"kW", big:true,  accent:true  },
          {label:"Current",   val:fmt(machine.tags?.current),    unit:"A",  big:false, accent:false },
          {label:"RPM",       val:fmt(machine.tags?.rpm, 0),     unit:"",   big:false, accent:false },
          // Temperature and pressure — only present on machines with the
          // corresponding sensor component instance. Absent from machine.tags
          // for every other machine, so these metrics simply don't render
          // elsewhere. A machine could have neither, either, or both.
          ...(machine.tags?.temperature != null
            ? [{label:"Temperature", val:fmt(machine.tags.temperature), unit:"°C", big:false, accent:false}]
            : []),
          ...(machine.tags?.pressure != null
            ? [{label:"Pressure", val:fmt(machine.tags.pressure), unit:"kg/cm²", big:false, accent:false}]
            : []),
        ].map(m=>{
          const valueColor =
            state === 'RUNNING' ? (m.accent ? C.red : C.text) :
            state === 'STOPPED' ? '#9ca3af' :
            C.muted;
          const displayVal = state === 'NO_DATA' ? '—' : m.val;
          return (
            <div key={m.label}>
              <div style={{fontSize:10,color:C.muted,fontWeight:500,marginBottom:1}}>{m.label}</div>
              <div style={{
                fontSize: m.big ? 20 : 14,
                fontWeight: m.big ? 800 : 700,
                color: valueColor,
                fontVariantNumeric:"tabular-nums",
                letterSpacing: m.big ? -.3 : -.1,
                lineHeight:1.1,
              }}>
                {displayVal}
                {displayVal !== "—" && m.unit && (
                  <span style={{fontSize:10,fontWeight:400,color:C.muted,marginLeft:2}}>{m.unit}</span>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Shift runtime bar — hidden until 5+ minutes of shift data */}
      <RuntimeBar runtime={runtime} />

      {/* Energy line — kWh and estimated cost for the current shift.
          Hidden when kwh_consumed < 0.01 (no meaningful data yet). */}
      {energy && energy.kwh_consumed >= 0.01 && (() => {
        const shiftLabel = energy.shift === 'day' ? 'Day' : 'Night';
        return (
          <div style={{ fontSize: 11, color: C.muted, marginTop: 2, marginBottom: 4 }}>
            {shiftLabel} energy:{' '}
            <span style={{ color: C.text, fontWeight: 600 }}>
              {energy.kwh_consumed.toFixed(1)} kWh
            </span>
            <span style={{ marginLeft: 6, color: C.muted }}>
              ≈ ₹{energy.cost_inr.toFixed(0)}
            </span>
          </div>
        );
      })()}

      {/* Footer — amber relative time when stale; IST clock time when fresh */}
      <div style={{
        borderTop:`1px solid ${C.border}`,paddingTop:9,
        fontSize:10, color: isStaleState ? C.amber : C.muted,
      }}>
        {isStaleState
          ? "Last seen " + lastSeenText(machine.last_updated)
          : "Updated " + toIST(machine.last_updated) + " IST"}
      </div>
    </div>
  );
};

/* ═══════════════════════════════════════════════════════════════
   FLEET DASHBOARD
═══════════════════════════════════════════════════════════════ */
const FleetDashboard = ({token, onLogout, onSelect}) => {
  const [fleet, setFleet]     = useState([]);
  const [summary, setSummary] = useState({
    total_machines: 0, running: 0, stopped: 0, total_power_kw: 0, last_updated: null,
  });
  const [time, setTime]             = useState(nowIST());
  const [loading, setLoading]       = useState(true);
  const [error, setError]           = useState(null);
  const [gatewayStatus, setGatewayStatus] = useState(null);
  const [shiftRuntime, setShiftRuntime]   = useState([]);
  const [shiftEnergy, setShiftEnergy]     = useState([]);
  // 'fleet' shows the machine grid; 'analytics' shows the AnalyticsPage panel.
  const [activePage, setActivePage] = useState('fleet');

  // Poll gateway status every 30 s — independent of 10 s machine polling.
  // On failure, setGatewayStatus(null) so the badge simply disappears.
  useEffect(() => {
    const fetchGatewayStatus = () => {
      apiFetch('/gateway/status', token)
        .then(data => setGatewayStatus(data))
        .catch(() => setGatewayStatus(null));
    };
    fetchGatewayStatus();
    const iv = setInterval(fetchGatewayStatus, 30_000);
    return () => clearInterval(iv);
  }, [token]);

  // Poll shift runtime every 60 s — feeds RuntimeBar on each machine tile.
  // Failures are silently swallowed so the main grid is never affected.
  useEffect(() => {
    if (!token) return;
    const fetchRuntime = () => {
      apiFetch('/runtime/fleet/current-shift', token)
        .then(data => setShiftRuntime(Array.isArray(data) ? data : []))
        .catch(() => {});
    };
    fetchRuntime();
    const id = setInterval(fetchRuntime, 60_000);
    return () => clearInterval(id);
  }, [token]);

  // Poll shift energy every 60 s — feeds the kWh/cost line on each machine tile.
  useEffect(() => {
    if (!token) return;
    const fetchEnergy = () => {
      apiFetch('/energy/fleet/current-shift', token)
        .then(data => setShiftEnergy(Array.isArray(data) ? data : []))
        .catch(() => {});
    };
    fetchEnergy();
    const id = setInterval(fetchEnergy, 60_000);
    return () => clearInterval(id);
  }, [token]);

  const refresh = useCallback(async () => {
    try {
      const [liveData, summaryData] = await Promise.all([
        apiFetch("/machines/live", token),
        apiFetch("/fleet/summary", token),
      ]);
      // Merge API rows with MACHINES master list.
      // Machines absent from the API (no telemetry yet, e.g. loose RS485 ferrule)
      // appear in the grid with empty tags — visible as STOPPED with "—" readings.
      const byId = Object.fromEntries(liveData.map(m => [m.machine_id, m]));
      const merged = MACHINES.map(m => {
        const api = byId[m.id];
        return api
          ? { ...api, model: m.model, slave_id: m.slave }
          : { machine_id: m.id, machine_name: m.name,
              component_instance_id: m.cid, model: m.model,
              slave_id: m.slave, last_updated: null, tags: {} };
      });
      setFleet(merged);
      setSummary(summaryData);
      setError(null);
    } catch (e) {
      if (e.status === 401) { onLogout(); return; }
      setError(e.message || "API unreachable");
    } finally {
      setLoading(false);
      setTime(nowIST());
    }
  }, [token, onLogout]);

  useEffect(() => {
    refresh();
    const iv = setInterval(refresh, POLL_MS);
    return () => clearInterval(iv);
  }, [refresh]);

  return (
    <div style={{
      minHeight:"100vh", background:C.bg,
      fontFamily:"-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif",
    }}>
      <style>{`
        @keyframes dotPulse{0%,100%{opacity:1}50%{opacity:.5}}
        @keyframes dotRing{0%{transform:scale(1);opacity:.4}100%{transform:scale(2.5);opacity:0}}
        *{box-sizing:border-box}
        .so{transition:background .12s}
        .so:hover{background:${C.bg}!important}
        @media(max-width:960px){.fg{grid-template-columns:repeat(3,1fr)!important}}
        @media(max-width:650px){.fg{grid-template-columns:repeat(2,1fr)!important}.ks{grid-template-columns:repeat(2,1fr)!important}}
        @media(max-width:400px){.fg{grid-template-columns:1fr!important}}
        @media(max-width:640px){.hide-on-mobile{display:none!important}}
      `}</style>

      {/* Header */}
      <header style={{
        background:C.white, borderBottom:`1px solid ${C.border}`,
        padding:"12px 20px", minHeight:56,
        display:"flex", alignItems:"center", justifyContent:"space-between",
        flexWrap:"wrap", gap:"8px 12px",
        position:"sticky", top:0, zIndex:100,
      }}>
        <div style={{display:"flex",alignItems:"center",gap:14,flexWrap:"wrap"}}>
          <div style={{display:"flex",alignItems:"center",gap:8}}>
            <img src="/mevion-logo.png" style={{height:48, width:"auto"}} alt="mevion"/>
          </div>
          <span style={{width:1,height:18,background:C.border}}/>
          {/* Fleet / Analytics tab pills */}
          <div style={{ display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}>
            {[['fleet', 'Fleet'], ['analytics', 'Analytics'], ['temperature', 'Temperature & Pressure'], ['uptime', 'Uptime'], ['water', 'Water']].map(([p, label]) => (
              <button key={p} onClick={() => setActivePage(p)} style={{
                background: activePage === p ? C.red : 'transparent',
                color: activePage === p ? '#fff' : C.muted,
                border: 'none', borderRadius: 6, padding: '4px 12px',
                fontSize: 13, fontWeight: activePage === p ? 600 : 400,
                cursor: 'pointer', fontFamily: 'inherit',
              }}>{label}</button>
            ))}
          </div>
        </div>
        <div style={{display:"flex",alignItems:"center",gap:14,flexWrap:"wrap"}}>
          {/* Gateway status badge — shown once the first /gateway/status fetch returns.
              Hidden on null (failed fetch or first load) so the header stays clean. */}
          {gatewayStatus !== null && (
            <div style={{display:"flex",alignItems:"center",gap:6,fontSize:13,flexWrap:"wrap"}}>
              {/* Coloured dot: green = online, amber = offline */}
              <span style={{
                width:8, height:8, borderRadius:"50%", display:"inline-block", flexShrink:0,
                background: gatewayStatus.is_online ? "#22c55e" : "#f59e0b",
              }}/>
              {/* Text: dark colours — the header background is white */}
              <span style={{color: gatewayStatus.is_online ? C.running : C.amber}}>
                {gatewayStatus.is_online
                  ? `Gateway · ${gatewayStatus.seconds_ago}s ago`
                  : `Gateway offline · ${lastSeenText(gatewayStatus.last_seen)}`
                }
              </span>
              {/* Modbus-error chip: only when online but some slaves failed */}
              {gatewayStatus.is_online && gatewayStatus.machines_failed > 0 && (
                <span style={{
                  background: "transparent", color: "#dc2626",
                  borderRadius: 4, padding: "1px 5px", fontSize: 11, fontWeight: 600,
                }}>
                  {gatewayStatus.machines_failed} Modbus error{gatewayStatus.machines_failed > 1 ? "s" : ""}
                </span>
              )}
            </div>
          )}
          <span className="hide-on-mobile" style={{fontSize:12,color:C.muted}}>{time} IST</span>
          <button className="so" onClick={onLogout} style={{
            padding:"6px 14px", border:`1.5px solid ${C.border}`,
            borderRadius:8, background:C.white, cursor:"pointer",
            fontSize:13, color:C.text, fontWeight:500,
          }}>Sign out</button>
        </div>
      </header>

      <main style={{padding:"20px 24px", maxWidth:1440, margin:"0 auto"}}>
        {/* KPI bar — values from /fleet/summary; total shows server count / master count.
            Hidden on the Temperature & Pressure board, which has its own summary strip
            and needs the vertical space to fit 1080p without scrolling. */}
        {activePage !== 'temperature' && (
        <div className="ks" style={{display:"grid",gridTemplateColumns:"repeat(4,1fr)",gap:14,marginBottom:20}}>
          {[
            {label:"Total machines", val:`${summary.total_machines} / ${MACHINES.length}`, unit:"",   color:C.text   },
            {label:"Running",        val:summary.running,                                   unit:"",   color:C.running},
            {label:"Stopped",        val:summary.stopped,                                   unit:"",   color:C.stopped},
            {label:"Total power",    val:(summary.total_power_kw ?? 0).toFixed(1),          unit:"kW", color:C.red    },
          ].map(k=>(
            <div key={k.label} style={{
              background:C.white, borderRadius:12, padding:"18px 20px",
              border:`1.5px solid ${C.border}`,
            }}>
              <div style={{fontSize:11,color:C.muted,marginBottom:5,fontWeight:500}}>{k.label}</div>
              <div style={{fontSize:30,fontWeight:900,color:k.color,fontVariantNumeric:"tabular-nums",letterSpacing:-1,lineHeight:1}}>
                {k.val}
                {k.unit && <span style={{fontSize:13,fontWeight:400,color:C.muted,marginLeft:4}}>{k.unit}</span>}
              </div>
            </div>
          ))}
        </div>
        )}

        {/* Gateway offline banner — driven by heartbeat, not individual machine staleness.
            A single machine with a Modbus timeout shows STALE on its tile; the fleet
            banner is reserved for the case where the gateway itself is unreachable. */}
        {(gatewayStatus !== null && !gatewayStatus.is_online) && (() => {
          return (
            <div style={{
              background:"#FFFBEB", border:"1px solid #FDE68A", borderRadius:8,
              padding:"10px 16px", marginBottom:14,
              color:"#92400E", fontSize:13, lineHeight:1.6,
            }}>
              <div style={{fontWeight:700,marginBottom:2}}>
                ⚠ Gateway offline — last seen {lastSeenText(gatewayStatus?.last_seen)}.
              </div>
              <div style={{fontSize:12,opacity:.85}}>
                The gateway may be offline or the factory internet connection may be down.
              </div>
            </div>
          );
        })()}

        {/* Error banner — shown when a poll fails; keeps last known grid visible */}
        {error && (
          <div style={{
            background:"#FFF5F5", border:"1px solid #FECACA", borderRadius:8,
            padding:"10px 16px", marginBottom:14,
            color:C.red, fontSize:13,
            display:"flex", justifyContent:"space-between", alignItems:"center",
          }}>
            <span>⚠ {error}</span>
            <span style={{color:C.muted, fontSize:11}}>Retrying in 10 s</span>
          </div>
        )}

        {/* Section label + grid — only shown on the fleet tab */}
        {activePage === 'fleet' && (
          <>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:13}}>
              <h2 style={{fontSize:13,fontWeight:700,color:C.text,margin:0,textTransform:"uppercase",letterSpacing:.5}}>
                Jet dyeing machines
              </h2>
              <span style={{fontSize:11,color:C.muted}}>Auto-refreshes every 10 s</span>
            </div>

            {loading ? (
              <div style={{textAlign:"center",padding:60,color:C.muted}}>Loading fleet data…</div>
            ) : fleet.length === 0 && error ? (
              <div style={{textAlign:"center",padding:60,color:C.red}}>{error}</div>
            ) : (
              <div className="fg" style={{display:"grid",gridTemplateColumns:"repeat(4,1fr)",gap:14}}>
                {fleet.map(m=>(
                  <Tile
                    key={m.machine_id}
                    machine={m}
                    onClick={()=>onSelect(m)}
                    runtime={getMachineRuntime(m.machine_id, shiftRuntime)}
                    energy={getMachineEnergy(m.machine_id, shiftEnergy)}
                  />
                ))}
              </div>
            )}
          </>
        )}

        {/* Analytics tab */}
        {activePage === 'analytics' && (
          <AnalyticsPage token={token} onLogout={onLogout} />
        )}

        {/* Temperature & Pressure tab */}
        {activePage === 'temperature' && (
          <TemperatureAndPressurePage token={token} onLogout={onLogout}
            fleet={fleet} fleetLoading={loading} fleetError={error} />
        )}

        {/* Uptime tab — Gantt timeline, heatmap calendar, OEE availability cards */}
        {activePage === 'uptime' && (
          <UptimePage token={token} onLogout={onLogout} />
        )}

        {/* Water tab — flowmeter totalizer consumption */}
        {activePage === 'water' && (
          <WaterPage token={token} onLogout={onLogout} />
        )}
      </main>
    </div>
  );
};

/* ═══════════════════════════════════════════════════════════════
   JET DETAIL PAGE
═══════════════════════════════════════════════════════════════ */
const METRICS_DEF = [
  {key:"frequency",      label:"Frequency",       unit:"Hz", color:C.red,     dec:2 },
  {key:"current",        label:"Current",          unit:"A",  color:"#2563EB", dec:2 },
  {key:"power",          label:"Power",            unit:"kW", color:"#D97706", dec:2 },
  {key:"rpm",            label:"RPM",              unit:"",   color:"#7C3AED", dec:0, int:true },
  {key:"output_voltage", label:"Output voltage",   unit:"V",  color:"#059669", dec:1 },
  {key:"dc_voltage",     label:"DC bus voltage",   unit:"V",  color:C.muted,   dec:1 },
  {key:"torque",         label:"Torque",           unit:"%",  color:"#DB2777", dec:1 },
];

const TIME_WINDOWS = [1, 3, 6, 12, 24];  // hours; drives the history fetch and chart title

const JetDetail = ({machine, token, onBack, onLogout}) => {
  const [live, setLive]               = useState(machine);
  const [hist, setHist]               = useState([]);
  const [active, setActive]           = useState("frequency");
  const [historyHours, setHistoryHours] = useState(1);
  const [time, setTime]               = useState(nowIST());
  const [error, setError]             = useState(null);

  const on  = (live.tags?.frequency ?? 0) > 0;
  const met = METRICS_DEF.find(m=>m.key===active) || METRICS_DEF[0];

  useEffect(() => {
    let cancelled = false;

    const fetchAll = async () => {
      try {
        const [liveData, histData] = await Promise.all([
          apiFetch(`/machines/${machine.machine_id}/live`, token),
          apiFetch(`/machines/${machine.machine_id}/history?hours=${historyHours}`, token),
        ]);
        if (cancelled) return;
        // Recover model/slave_id from master list — not present in the live API response.
        const master = MACHINES_MAP[machine.machine_id] || {};
        setLive({ ...liveData, model: master.model, slave_id: master.slave });
        setHist(flattenHistory(histData.data));
        setError(null);
      } catch (e) {
        if (cancelled) return;
        if (e.status === 401) { onLogout(); return; }
        setError(e.message || "API unreachable");
      }
      if (!cancelled) setTime(nowIST());
    };

    fetchAll();
    const iv = setInterval(fetchAll, POLL_MS);
    return () => { cancelled = true; clearInterval(iv); };
  }, [machine.machine_id, token, onLogout, historyHours]);

  // fmt here is scoped to JetDetail to handle the "alive" check:
  // dc_voltage is shown even when frequency=0 (machine stopped but powered).
  // It intentionally shadows the module-level fmt — JetDetail needs metric context.
  const fmt = (m, val) => {
    const alive = on || m.key === "dc_voltage";
    if (!alive || val === undefined || val === null) return "—";
    if (m.int) return Math.round(val).toLocaleString();
    return parseFloat(val).toFixed(m.dec);
  };

  return (
    <div style={{
      minHeight:"100vh", background:C.bg,
      fontFamily:"-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif",
    }}>
      <style>{`
        @keyframes dotPulse{0%,100%{opacity:1}50%{opacity:.5}}
        @keyframes dotRing{0%{transform:scale(1);opacity:.4}100%{transform:scale(2.5);opacity:0}}
        *{box-sizing:border-box}
        .mc{transition:all .14s;cursor:pointer}
        .mc:hover{box-shadow:0 0 0 3px rgba(227,24,55,.1)!important;border-color:${C.red}!important}
        .so{transition:background .12s}.so:hover{background:${C.bg}!important}
        @media(max-width:800px){.mr{grid-template-columns:repeat(4,1fr)!important}}
        @media(max-width:500px){.mr{grid-template-columns:repeat(2,1fr)!important}}
      `}</style>

      {/* Header */}
      <header style={{
        background:C.white, borderBottom:`1px solid ${C.border}`,
        padding:"0 24px", height:56,
        display:"flex", alignItems:"center", justifyContent:"space-between",
        position:"sticky", top:0, zIndex:100,
      }}>
        <div style={{display:"flex",alignItems:"center",gap:12}}>
          <button className="so" onClick={onBack} style={{
            padding:"6px 12px", border:`1.5px solid ${C.border}`,
            borderRadius:8, background:C.white, cursor:"pointer",
            fontSize:13, color:C.text, fontWeight:600,
            display:"flex", alignItems:"center", gap:5,
          }}>← Fleet</button>
          <span style={{width:1,height:18,background:C.border}}/>
          <span style={{fontSize:15,fontWeight:800,color:C.text}}>{machine.machine_name}</span>
          <div style={{display:"flex",alignItems:"center",gap:6}}>
            <Dot on={on}/>
            <span style={{fontSize:10,fontWeight:700,color:on?C.running:C.stopped,letterSpacing:.5}}>
              {on?"RUNNING":"STOPPED"}
            </span>
          </div>
        </div>
        <div style={{display:"flex",alignItems:"center",gap:12}}>
          <span style={{fontSize:11,color:C.muted}}>{time} IST</span>
          <div style={{display:"flex",alignItems:"center",gap:6}}>
            <img src="/mevion-logo.png" style={{height:44, width:"auto"}} alt="mevion"/>
          </div>
        </div>
      </header>

      <main style={{padding:"20px 24px", maxWidth:1440, margin:"0 auto"}}>
        {/* Badge row */}
        <div style={{marginBottom:16,display:"flex",gap:10,alignItems:"center"}}>
          <span style={{
            fontSize:12, background:"#F3F4F6", color:C.muted,
            padding:"3px 10px", borderRadius:6, fontWeight:500,
          }}>{machine.model}</span>
          <span style={{fontSize:12,color:C.muted}}>
            Slave {machine.slave_id} · Last seen {toIST(live.last_updated)} IST
          </span>
        </div>

        {/* Error banner — keeps last known data visible with a clear warning */}
        {error && (
          <div style={{
            background:"#FFF5F5", border:"1px solid #FECACA", borderRadius:8,
            padding:"10px 16px", marginBottom:14, color:C.red, fontSize:13,
          }}>⚠ {error} — showing last known data</div>
        )}

        {/* Metrics row */}
        <div className="mr" style={{display:"grid",gridTemplateColumns:"repeat(7,1fr)",gap:12,marginBottom:20}}>
          {METRICS_DEF.map(m=>{
            const isAct = active===m.key;
            const val   = live.tags?.[m.key];
            const alive = on || m.key==="dc_voltage";
            return (
              <div
                key={m.key} className="mc"
                onClick={()=>setActive(m.key)}
                style={{
                  background:C.white, borderRadius:10, padding:"14px 14px",
                  border:`1.5px solid ${isAct ? m.color : C.border}`,
                  boxShadow: isAct ? `0 0 0 3px ${m.color}22` : "none",
                }}
              >
                <div style={{fontSize:10,color:C.muted,marginBottom:3,fontWeight:500}}>{m.label}</div>
                <div style={{
                  fontSize:17, fontWeight:800,
                  color: alive ? m.color : C.stopped,
                  fontVariantNumeric:"tabular-nums", letterSpacing:-.2,
                }}>
                  {fmt(m,val)}
                  {alive && val !== undefined && val !== null && m.unit && (
                    <span style={{fontSize:10,fontWeight:400,color:C.muted,marginLeft:2}}>{m.unit}</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {/* Chart panel */}
        <div style={{background:C.white,borderRadius:12,padding:"22px 24px",border:`1.5px solid ${C.border}`}}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:16}}>
            <div>
              <div style={{fontSize:14,fontWeight:700,color:C.text}}>
                {met.label} — last {historyHours === 1 ? "60 minutes" : `${historyHours} hours`}
              </div>
              <div style={{fontSize:11,color:C.muted,marginTop:3}}>
                Select a metric above to switch view · auto-refreshes every 10 s
              </div>
            </div>
            <div style={{
              fontSize:28, fontWeight:900, color:met.color,
              fontVariantNumeric:"tabular-nums", letterSpacing:-1,
            }}>
              {fmt(met, live.tags?.[met.key])}
              <span style={{fontSize:13,fontWeight:400,color:C.muted,marginLeft:4}}>{met.unit}</span>
            </div>
          </div>

          {/* Time window selector — changes history fetch depth and chart title */}
          <div style={{display:"flex",gap:6,marginBottom:16}}>
            {TIME_WINDOWS.map(h => (
              <button
                key={h}
                onClick={()=>setHistoryHours(h)}
                style={{
                  padding:"4px 12px", borderRadius:6, fontFamily:"inherit",
                  border: historyHours===h ? "none" : "1px solid #374151",
                  background: historyHours===h ? C.red : "transparent",
                  color: historyHours===h ? "#fff" : "#9ca3af",
                  fontWeight: historyHours===h ? 700 : 400,
                  fontSize:12, cursor:"pointer",
                }}
              >{h}h</button>
            ))}
          </div>

          {/* flattenHistory maps { bucket, tags:{...} } → { label, frequency, power, ... }
              so dataKey={active} reads the right field without any chart code changes. */}
          <ResponsiveContainer width="100%" height={250}>
            <AreaChart data={hist} margin={{top:4,right:8,left:-8,bottom:0}}>
              <defs>
                <linearGradient id={`g_${active}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%"  stopColor={met.color} stopOpacity={0.13}/>
                  <stop offset="95%" stopColor={met.color} stopOpacity={0}/>
                </linearGradient>
              </defs>
              <CartesianGrid strokeDasharray="3 3" stroke={C.border} vertical={false}/>
              <XAxis dataKey="label" tick={{fontSize:10,fill:C.muted}} tickLine={false} axisLine={false} interval={9}/>
              <YAxis tick={{fontSize:10,fill:C.muted}} tickLine={false} axisLine={false} width={38}/>
              <Tooltip
                contentStyle={{background:C.white,border:`1px solid ${C.border}`,borderRadius:8,fontSize:12}}
                formatter={v=>[`${typeof v==="number"?v.toFixed(met.dec):v} ${met.unit}`,met.label]}
                labelStyle={{color:C.text,fontWeight:600}}
              />
              <Area
                type="monotone" dataKey={active}
                stroke={met.color} strokeWidth={2}
                fill={`url(#g_${active})`}
                dot={false} activeDot={{r:4,strokeWidth:0,fill:met.color}}
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </main>
    </div>
  );
};

/* ═══════════════════════════════════════════════════════════════
   ANALYTICS PAGE
   Dark-themed panel embedded in FleetDashboard's <main> area.
   Fleet view: stacked BarChart of top-8 machines by total runtime.
   Machine view: daily bar chart for one machine (0–24h y-axis).
═══════════════════════════════════════════════════════════════ */
const BAR_COLORS = [
  "#E31837","#2563EB","#D97706","#7C3AED","#059669","#DB2777","#0891B2","#16A34A",
  "#9333EA","#C2410C","#065F46","#1D4ED8","#92400E","#374151",
];

// Format minutes as "Xh Ym". Used in summary tables and cards.
function fmtMinutes(min) {
  if (!min || min < 1) return '0m';
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

// Return the top-n machine names sorted by total runtime (descending).
function getTopMachineKeys(summaries, n = 8) {
  return [...summaries]
    .sort((a, b) => b.total_runtime_minutes - a.total_runtime_minutes)
    .slice(0, n)
    .map(s => s.machine_name);
}

// Pivot daily_rows into one object per calendar day with machine names as keys
// (values in hours). Recharts stacked BarChart reads this shape directly.
function getChartData(dailyRows, topKeys) {
  const byDay = {};
  for (const row of dailyRows) {
    if (!topKeys.includes(row.machine_name)) continue;
    // operational_day is an ISO datetime string — take the date part only.
    const dayKey = row.operational_day.slice(0, 10);
    if (!byDay[dayKey]) byDay[dayKey] = { day: dayKey };
    byDay[dayKey][row.machine_name] = parseFloat((row.runtime_minutes / 60).toFixed(2));
  }
  return Object.values(byDay).sort((a, b) => a.day.localeCompare(b.day));
}

// Shape daily rows for the single-machine bar chart (hours per day).
function getMachineChartData(dailyRows) {
  return dailyRows.map(row => ({
    day:   row.operational_day.slice(0, 10),
    hours: parseFloat((row.runtime_minutes / 60).toFixed(2)),
  }));
}

const AnalyticsPage = ({ token, onLogout }) => {
  const [view, setView]                 = useState('fleet');   // 'fleet' | 'machine'
  const [preset, setPreset]             = useState('7d');       // '7d'|'30d'|'90d'|'365d'|'custom'
  const [fromDate, setFromDate]         = useState(() => {
    const d = new Date(); d.setDate(d.getDate() - 6);
    return d.toISOString().slice(0, 10);
  });
  const [toDate, setToDate]             = useState(() => new Date().toISOString().slice(0, 10));
  const [selectedMachine, setSelectedMachine] = useState(MACHINES[0]);
  const [rangeData, setRangeData]               = useState(null);
  const [machineData, setMachineData]           = useState(null);
  const [energyRangeData, setEnergyRangeData]   = useState(null);
  const [machineEnergyData, setMachineEnergyData] = useState(null);
  const [loading, setLoading]                   = useState(false);
  const [error, setError]                       = useState(null);
  const [analyticsTab, setAnalyticsTab]         = useState('runtime'); // 'runtime' | 'energy'

  // Update fromDate/toDate when a preset pill is clicked.
  const applyPreset = (p) => {
    setPreset(p);
    if (p === 'custom') return;
    const daysBack = { '7d': 6, '30d': 29, '90d': 89, '365d': 364 }[p];
    const from = new Date(); from.setDate(from.getDate() - daysBack);
    setFromDate(from.toISOString().slice(0, 10));
    setToDate(new Date().toISOString().slice(0, 10));
  };

  // Fetch fleet data (runtime or energy) whenever view, dates, tab, or token change.
  useEffect(() => {
    if (view !== 'fleet' || !fromDate || !toDate) return;
    setLoading(true); setError(null);
    const url = analyticsTab === 'energy'
      ? `/energy/fleet/range?from_date=${fromDate}&to_date=${toDate}`
      : `/runtime/fleet/range?from_date=${fromDate}&to_date=${toDate}`;
    apiFetch(url, token)
      .then(data => { if (analyticsTab === 'energy') setEnergyRangeData(data); else setRangeData(data); })
      .catch(e => { if (e.status === 401) onLogout(); else setError(e.message || 'Failed to load'); })
      .finally(() => setLoading(false));
  }, [view, fromDate, toDate, token, onLogout, analyticsTab]);

  // Fetch single-machine data (runtime or energy) whenever view, machine, dates, or tab change.
  useEffect(() => {
    if (view !== 'machine' || !fromDate || !toDate || !selectedMachine) return;
    setLoading(true); setError(null);
    const url = analyticsTab === 'energy'
      ? `/energy/machines/${selectedMachine.id}/range?from_date=${fromDate}&to_date=${toDate}`
      : `/runtime/machines/${selectedMachine.id}/range?from_date=${fromDate}&to_date=${toDate}`;
    apiFetch(url, token)
      .then(data => { if (analyticsTab === 'energy') setMachineEnergyData(data); else setMachineData(data); })
      .catch(e => { if (e.status === 401) onLogout(); else setError(e.message || 'Failed to load'); })
      .finally(() => setLoading(false));
  }, [view, fromDate, toDate, selectedMachine, token, onLogout, analyticsTab]);

  // Light theme tokens (Analytics panel only — matches TemperatureAndPressurePage's white theme).
  // bg is transparent so the panel inherits the page's light-gray background (C.bg),
  // letting the white bordered cards stand out — same visual hierarchy as TemperatureAndPressurePage.
  const lt = {
    bg:     'transparent',
    card:   '#ffffff',
    text:   '#1f2937',
    muted:  '#6b7280',
    border: '#e5e7eb',
  };

  const PRESETS = ['7d', '30d', '90d', '365d', 'custom'];

  const topKeys         = rangeData   ? getTopMachineKeys(rangeData.summaries, 8) : [];
  const chartData       = rangeData   ? getChartData(rangeData.daily_rows, topKeys) : [];
  const machineChartData= machineData ? getMachineChartData(machineData.daily_rows) : [];

  return (
    <div style={{ background: lt.bg, borderRadius: 12, padding: '20px 24px', minHeight: 480, color: lt.text, fontFamily: 'inherit' }}>

      {/* Runtime / Energy tab toggle */}
      <div style={{ display: 'flex', gap: 4, marginBottom: 16 }}>
        {[['runtime', 'Runtime'], ['energy', 'Energy & Cost']].map(([val, label]) => (
          <button key={val} onClick={() => setAnalyticsTab(val)} style={{
            padding: '6px 16px', borderRadius: 6, fontSize: 14, fontFamily: 'inherit',
            background: analyticsTab === val ? C.red : 'transparent',
            color:      analyticsTab === val ? '#fff' : lt.muted,
            border:     `1px solid ${analyticsTab === val ? C.red : lt.border}`,
            cursor: 'pointer', fontWeight: analyticsTab === val ? 600 : 400,
          }}>{label}</button>
        ))}
      </div>

      {/* Controls bar */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center', marginBottom: 20, paddingBottom: 16, borderBottom: `1px solid ${lt.border}` }}>

        {/* View toggle */}
        <div style={{ display: 'flex', gap: 4 }}>
          {[['fleet','All machines'],['machine','One machine']].map(([v, label]) => (
            <button key={v} onClick={() => setView(v)} style={{
              background: view === v ? C.red : lt.card,
              color:  view === v ? '#fff' : lt.muted,
              border: `1px solid ${view === v ? C.red : lt.border}`,
              borderRadius: 6, padding: '5px 14px', fontSize: 13,
              fontWeight: view === v ? 600 : 400, cursor: 'pointer', fontFamily: 'inherit',
            }}>{label}</button>
          ))}
        </div>

        {/* Date range presets */}
        <div style={{ display: 'flex', gap: 4 }}>
          {PRESETS.map(p => (
            <button key={p} onClick={() => applyPreset(p)} style={{
              background: preset === p ? lt.border : 'transparent',
              color: preset === p ? lt.text : lt.muted,
              border: `1px solid ${lt.border}`, borderRadius: 6,
              padding: '4px 10px', fontSize: 12, cursor: 'pointer',
              fontWeight: preset === p ? 600 : 400, fontFamily: 'inherit',
            }}>{p === 'custom' ? 'Custom' : p}</button>
          ))}
        </div>

        {/* Custom date pickers — visible only when preset === 'custom' */}
        {preset === 'custom' && (
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input type="date" value={fromDate} onChange={e => setFromDate(e.target.value)}
              style={{ background: lt.card, color: lt.text, border: `1px solid ${lt.border}`, borderRadius: 6, padding: '4px 8px', fontSize: 12 }}
            />
            <span style={{ color: lt.muted, fontSize: 12 }}>to</span>
            <input type="date" value={toDate} onChange={e => setToDate(e.target.value)}
              style={{ background: lt.card, color: lt.text, border: `1px solid ${lt.border}`, borderRadius: 6, padding: '4px 8px', fontSize: 12 }}
            />
          </div>
        )}

        {/* Machine selector — only in machine view */}
        {view === 'machine' && (
          <select
            value={selectedMachine.id}
            onChange={e => setSelectedMachine(MACHINES.find(m => m.id === parseInt(e.target.value)))}
            style={{ background: lt.card, color: lt.text, border: `1px solid ${lt.border}`, borderRadius: 6, padding: '4px 10px', fontSize: 13 }}
          >
            {MACHINES.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
        )}
      </div>

      {loading && (
        <div style={{ textAlign: 'center', padding: 48, color: lt.muted }}>Loading…</div>
      )}

      {error && (
        <div style={{ color: '#dc2626', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 8, padding: '10px 16px', marginBottom: 16 }}>
          ⚠ {error}
        </div>
      )}

      {/* ── Fleet view — Runtime tab ───────────────────────────── */}
      {analyticsTab === 'runtime' && view === 'fleet' && rangeData && !loading && (
        <>
          {/* Stacked bar chart */}
          <div style={{ background: lt.card, borderRadius: 12, padding: '20px 24px', marginBottom: 16, border: `1px solid ${lt.border}` }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: lt.text, marginBottom: 4 }}>
              Daily runtime — all machines
            </div>
            <div style={{ fontSize: 11, color: lt.muted, marginBottom: 16 }}>
              {fromDate} → {toDate} · Hours per day · top 8 machines by total runtime
            </div>
            {chartData.length === 0 ? (
              <div style={{ color: lt.muted, textAlign: 'center', padding: 32 }}>No data for selected range</div>
            ) : (
              <ResponsiveContainer width="100%" height={320}>
                <LineChart data={chartData} margin={{ top: 4, right: 8, left: 0, bottom: 4 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#f3f4f6" vertical={false} />
                  <XAxis dataKey="day" tick={{ fill: '#6b7280', fontSize: 11 }}
                    tickFormatter={d => d.slice(5)} />
                  <YAxis tick={{ fill: '#6b7280', fontSize: 11 }}
                    tickFormatter={v => `${Math.round(v)}h`} />
                  <Tooltip
                    contentStyle={{ background: '#fff', border: '1px solid #e5e7eb',
                      borderRadius: 8, fontSize: 12 }}
                    formatter={(val, name) => [`${val}h`, name]}
                    labelFormatter={l => `Op. day: ${l}`}
                  />
                  <Legend wrapperStyle={{ fontSize: 11, color: '#6b7280' }} />
                  {topKeys.map((key, i) => (
                    <Line
                      key={key}
                      type="monotone"
                      dataKey={key}
                      stroke={BAR_COLORS[i % BAR_COLORS.length]}
                      strokeWidth={2}
                      dot={false}
                      activeDot={{ r: 4 }}
                    />
                  ))}
                </LineChart>
              </ResponsiveContainer>
            )}
          </div>

          {/* Summary table */}
          <div style={{ background: lt.card, borderRadius: 12, padding: '20px 24px', border: `1px solid ${lt.border}` }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: lt.text, marginBottom: 16 }}>Machine summary</div>
            <div style={{ overflowX: 'auto', WebkitOverflowScrolling: 'touch' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12, minWidth: 640 }}>
              <thead>
                <tr style={{ color: lt.muted, borderBottom: `1px solid ${lt.border}` }}>
                  {['Machine', 'Total runtime', 'Utilisation', 'Avg / day', 'Best day', 'Days w/ data'].map(h => (
                    <th key={h} style={{ textAlign: 'left', padding: '6px 10px', fontWeight: 600 }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rangeData.summaries.map(s => (
                  <tr key={s.machine_id} style={{ borderBottom: `1px solid ${lt.border}`, color: lt.text }}>
                    <td style={{ padding: '8px 10px', fontWeight: 600 }}>{s.machine_name}</td>
                    <td style={{ padding: '8px 10px' }}>{fmtMinutes(s.total_runtime_minutes)}</td>
                    <td style={{ padding: '8px 10px' }}>
                      <span style={{ color: s.utilisation_pct >= 70 ? '#16a34a' : s.utilisation_pct >= 40 ? '#d97706' : '#dc2626' }}>
                        {s.utilisation_pct.toFixed(1)}%
                      </span>
                    </td>
                    <td style={{ padding: '8px 10px' }}>{fmtMinutes(s.avg_runtime_per_day_minutes)}</td>
                    <td style={{ padding: '8px 10px' }}>{fmtMinutes(s.best_day_runtime_minutes)}</td>
                    <td style={{ padding: '8px 10px', color: lt.muted }}>{s.days_with_data}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </div>
        </>
      )}

      {/* ── Machine view — Runtime tab ──────────────────────────── */}
      {analyticsTab === 'runtime' && view === 'machine' && machineData && !loading && (
        <>
          {/* Daily runtime bar chart for one machine */}
          <div style={{ background: lt.card, borderRadius: 12, padding: '20px 24px', marginBottom: 16, border: `1px solid ${lt.border}` }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: lt.text, marginBottom: 4 }}>
              {machineData.machine_name} — daily runtime
            </div>
            <div style={{ fontSize: 11, color: lt.muted, marginBottom: 16 }}>
              {fromDate} → {toDate} · Hours running per operational day (max 24 h)
            </div>
            {machineChartData.length === 0 ? (
              <div style={{ color: lt.muted, textAlign: 'center', padding: 32 }}>No data for selected range</div>
            ) : (
              <ResponsiveContainer width="100%" height={280}>
                <LineChart data={machineChartData} margin={{ top: 4, right: 8, left: 0, bottom: 4 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#f3f4f6" vertical={false} />
                  <XAxis dataKey="day" tick={{ fill: '#6b7280', fontSize: 11 }}
                    tickFormatter={d => d.slice(5)} />
                  <YAxis tick={{ fill: '#6b7280', fontSize: 11 }}
                    tickFormatter={v => `${Math.round(v)}h`} domain={[0, 'auto']} />
                  <Tooltip
                    contentStyle={{ background: '#fff', border: '1px solid #e5e7eb',
                      borderRadius: 8, fontSize: 12 }}
                    formatter={val => [`${val}h`, 'Runtime']}
                    labelFormatter={l => `Op. day: ${l}`}
                  />
                  <Line
                    type="monotone"
                    dataKey="hours"
                    stroke={C.red}
                    strokeWidth={2}
                    dot={{ fill: C.red, r: 3 }}
                    activeDot={{ r: 5 }}
                  />
                </LineChart>
              </ResponsiveContainer>
            )}
          </div>

          {/* Summary stat cards */}
          {(() => {
            const s = machineData.summary;
            return (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12 }}>
                {[
                  { label: 'Total runtime',  val: fmtMinutes(s.total_runtime_minutes)         },
                  { label: 'Utilisation',    val: `${s.utilisation_pct.toFixed(1)}%`          },
                  { label: 'Avg / day',      val: fmtMinutes(s.avg_runtime_per_day_minutes)   },
                  { label: 'Best day',       val: fmtMinutes(s.best_day_runtime_minutes)      },
                  { label: 'Worst day',      val: fmtMinutes(s.worst_day_runtime_minutes)     },
                  { label: 'Days with data', val: `${s.days_with_data}`                       },
                ].map(card => (
                  <div key={card.label} style={{ background: lt.card, borderRadius: 10, padding: '14px 16px', border: `1px solid ${lt.border}` }}>
                    <div style={{ fontSize: 10, color: lt.muted, marginBottom: 5, fontWeight: 500, textTransform: 'uppercase', letterSpacing: 0.5 }}>
                      {card.label}
                    </div>
                    <div style={{ fontSize: 20, fontWeight: 800, color: lt.text, fontVariantNumeric: 'tabular-nums' }}>
                      {card.val}
                    </div>
                  </div>
                ))}
              </div>
            );
          })()}
        </>
      )}

      {/* ── Fleet view — Energy tab ─────────────────────────────── */}
      {analyticsTab === 'energy' && view === 'fleet' && energyRangeData && !loading && (() => {
        // Build chart data: one object per day, machine names (short form) as keys.
        const byDay = {};
        energyRangeData.daily_rows.forEach(row => {
          const day = row.operational_day.slice(0, 10);
          if (!byDay[day]) byDay[day] = { day };
          const key = row.machine_name.replace('Jet ', 'J');
          byDay[day][key] = parseFloat(row.kwh_consumed.toFixed(1));
        });
        const energyChartData = Object.values(byDay).sort((a, b) => a.day.localeCompare(b.day));
        const machineKeys = [...energyRangeData.summaries]
          .sort((a, b) => b.total_kwh - a.total_kwh)
          .slice(0, 8)
          .map(s => s.machine_name.replace('Jet ', 'J'));

        const totalKwh  = energyRangeData.summaries.reduce((a, s) => a + s.total_kwh, 0);
        const totalCost = energyRangeData.summaries.reduce((a, s) => a + s.total_cost_inr, 0);

        return (
          <>
            {/* Stacked kWh bar chart */}
            <div style={{ background: lt.card, borderRadius: 12, padding: '20px 24px', marginBottom: 16, border: `1px solid ${lt.border}` }}>
              <div style={{ fontSize: 14, fontWeight: 700, color: lt.text, marginBottom: 4 }}>
                Energy consumption (kWh) — top 8 machines
              </div>
              <div style={{ fontSize: 11, color: lt.muted, marginBottom: 16 }}>
                {fromDate} → {toDate} · kWh per operational day · tariff ₹{energyRangeData.tariff_per_kwh_inr}/kWh
              </div>
              {energyChartData.length === 0 ? (
                <div style={{ color: lt.muted, textAlign: 'center', padding: 32 }}>No data for selected range</div>
              ) : (
                <ResponsiveContainer width="100%" height={320}>
                  <LineChart data={energyChartData} margin={{ top: 4, right: 8, left: 0, bottom: 4 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#f3f4f6" vertical={false} />
                    <XAxis dataKey="day" tick={{ fill: '#6b7280', fontSize: 11 }}
                      tickFormatter={d => d.slice(5)} />
                    <YAxis tick={{ fill: '#6b7280', fontSize: 11 }}
                      tickFormatter={v => `${Math.round(v)}kWh`} />
                    <Tooltip
                      contentStyle={{ background: '#fff', border: '1px solid #e5e7eb',
                        borderRadius: 8, fontSize: 12 }}
                      formatter={(val, name) => [`${val} kWh`, `Jet ${name.replace('J', '')}`]}
                      labelFormatter={l => `Op. day: ${l}`}
                    />
                    <Legend formatter={name => `Jet ${name.replace('J', '')}`}
                      wrapperStyle={{ fontSize: 11, color: '#6b7280' }} />
                    {machineKeys.map((key, i) => (
                      <Line
                        key={key}
                        type="monotone"
                        dataKey={key}
                        stroke={BAR_COLORS[i % BAR_COLORS.length]}
                        strokeWidth={2}
                        dot={false}
                        activeDot={{ r: 4 }}
                      />
                    ))}
                  </LineChart>
                </ResponsiveContainer>
              )}
            </div>

            {/* Cost summary table */}
            <div style={{ background: lt.card, borderRadius: 12, overflow: 'hidden', border: `1px solid ${lt.border}` }}>
              <div style={{ overflowX: 'auto', WebkitOverflowScrolling: 'touch' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13, minWidth: 640 }}>
                <thead>
                  <tr style={{ borderBottom: `1px solid ${lt.border}` }}>
                    {['Machine', 'Total kWh', 'Total Cost (₹)', 'Avg kWh / Day', 'Peak Day'].map(h => (
                      <th key={h} style={{ padding: '10px 16px', textAlign: 'left',
                        color: lt.muted, fontWeight: 600, fontSize: 12 }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {energyRangeData.summaries.map((s, i) => (
                    <tr key={s.machine_id} style={{ borderBottom: `1px solid ${lt.border}`,
                      background: i % 2 === 0 ? 'transparent' : '#f9fafb' }}>
                      <td style={{ padding: '10px 16px', color: lt.text, fontWeight: 600 }}>{s.machine_name}</td>
                      <td style={{ padding: '10px 16px', color: lt.text }}>{s.total_kwh.toFixed(1)}</td>
                      <td style={{ padding: '10px 16px', color: '#16a34a', fontWeight: 600 }}>
                        ₹{s.total_cost_inr.toFixed(0).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}
                      </td>
                      <td style={{ padding: '10px 16px', color: lt.muted }}>{s.avg_kwh_per_day.toFixed(1)} kWh</td>
                      <td style={{ padding: '10px 16px', color: '#d97706' }}>{s.peak_day_kwh.toFixed(1)} kWh</td>
                    </tr>
                  ))}
                  {/* Fleet total row */}
                  <tr style={{ borderTop: `2px solid ${lt.border}`, background: '#f9fafb' }}>
                    <td style={{ padding: '10px 16px', color: lt.text, fontWeight: 700 }}>TOTAL</td>
                    <td style={{ padding: '10px 16px', color: lt.text, fontWeight: 700 }}>{totalKwh.toFixed(1)}</td>
                    <td style={{ padding: '10px 16px', color: '#16a34a', fontWeight: 700 }}>
                      ₹{totalCost.toFixed(0).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}
                    </td>
                    <td colSpan={2} />
                  </tr>
                </tbody>
              </table>
              </div>
            </div>
          </>
        );
      })()}

      {/* ── Machine view — Energy tab ───────────────────────────── */}
      {analyticsTab === 'energy' && view === 'machine' && machineEnergyData && !loading && (() => {
        const s = machineEnergyData.summary;
        // Daily kWh bar chart for one machine
        const energyMachineChartData = machineEnergyData.daily_rows.map(row => ({
          day: row.operational_day.slice(0, 10),
          kwh: parseFloat(row.kwh_consumed.toFixed(2)),
        }));
        return (
          <>
            <div style={{ background: lt.card, borderRadius: 12, padding: '20px 24px', marginBottom: 16, border: `1px solid ${lt.border}` }}>
              <div style={{ fontSize: 14, fontWeight: 700, color: lt.text, marginBottom: 4 }}>
                {machineEnergyData.machine_name} — daily energy consumption
              </div>
              <div style={{ fontSize: 11, color: lt.muted, marginBottom: 16 }}>
                {fromDate} → {toDate} · kWh per operational day · ₹{machineEnergyData.tariff_per_kwh_inr}/kWh
              </div>
              {energyMachineChartData.length === 0 ? (
                <div style={{ color: lt.muted, textAlign: 'center', padding: 32 }}>No data for selected range</div>
              ) : (
                <ResponsiveContainer width="100%" height={280}>
                  <LineChart data={energyMachineChartData} margin={{ top: 4, right: 8, left: 0, bottom: 4 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#f3f4f6" vertical={false} />
                    <XAxis dataKey="day" tick={{ fill: '#6b7280', fontSize: 11 }}
                      tickFormatter={d => d.slice(5)} />
                    <YAxis tick={{ fill: '#6b7280', fontSize: 11 }}
                      tickFormatter={v => `${Math.round(v)}kWh`} />
                    <Tooltip
                      contentStyle={{ background: '#fff', border: '1px solid #e5e7eb',
                        borderRadius: 8, fontSize: 12 }}
                      formatter={val => [`${val} kWh`, 'Energy']}
                      labelFormatter={l => `Op. day: ${l}`}
                    />
                    <Line
                      type="monotone"
                      dataKey="kwh"
                      stroke={C.red}
                      strokeWidth={2}
                      dot={{ fill: C.red, r: 3 }}
                      activeDot={{ r: 5 }}
                    />
                  </LineChart>
                </ResponsiveContainer>
              )}
            </div>

            {/* Summary cards */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 16, marginTop: 8 }}>
              {[
                { label: 'Total Energy', value: `${s.total_kwh.toFixed(1)} kWh`                 },
                { label: 'Total Cost',   value: `₹${s.total_cost_inr.toFixed(0)}`, color: '#16a34a' },
                { label: 'Avg / Op-Day', value: `${s.avg_kwh_per_day.toFixed(1)} kWh`          },
                { label: 'Peak Day',     value: `${s.peak_day_kwh.toFixed(1)} kWh`, color: '#d97706' },
              ].map(card => (
                <div key={card.label} style={{ background: lt.card, borderRadius: 10, padding: '16px 20px', border: `1px solid ${lt.border}` }}>
                  <div style={{ fontSize: 12, color: lt.muted, marginBottom: 6 }}>{card.label}</div>
                  <div style={{ fontSize: 22, fontWeight: 700, color: card.color || lt.text }}>
                    {card.value}
                  </div>
                </div>
              ))}
            </div>
          </>
        );
      })()}
    </div>
  );
};

/* ═══════════════════════════════════════════════════════════════
   TEMPERATURE & PRESSURE PAGE — data-driven, machine-agnostic.
   Any machine with a temperature and/or pressure tag in its /machines/live
   payload appears in the selector below; nothing is hardcoded to Jet 27.
═══════════════════════════════════════════════════════════════ */

// Display ranges for the two gauge types. Not exposed anywhere in the DB
// today (tag_definition has no min/max columns), so — same as the original
// thermometer — these live here as named constants rather than per-card
// literals. Pressure range matches the Baumer CTX3.2.3.B20.0 transmitters
// currently deployed (0-6 bar rated, converted to kg/cm² by the gateway's
// read_ai8ch_pressure(): 6 bar × 1.01972 kg/cm²/bar = 6.118).
// Temperature max 150: the jets run up to ~135 °C (Jet 21 read 135.8 °C on
// 2026-11-02), which pinned the old 120 °C scale at full.
const TEMP_RANGE     = { min: 0, max: 150 };
const PRESSURE_RANGE = { min: 0, max: 6.118 };

// 24-hour IST time label — used for chart x-axes (requirement: no AM/PM,
// avoids the "07:45 pm07:49 pn" overlap the 12-hour format produced).
// Accepts either an ISO timestamp string (chart bucket data from the API) or
// an already-constructed Date object (e.g. GanttView's computed tick marks) —
// calling .endsWith on a Date threw "e.endsWith is not a function" and blanked
// the whole Uptime tab.
function fmtIST24(value) {
  if (!value) return '—';
  const d = value instanceof Date
    ? value
    : new Date(value.endsWith('Z') ? value : value + 'Z');
  return d.toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

// angleDeg: 0 = due east (right), 90 = due north (up), 180 = due west (left) —
// standard math convention, y flipped since SVG y grows downward.
function polarPoint(cx, cy, r, angleDeg) {
  const rad = (angleDeg * Math.PI) / 180;
  return { x: cx + r * Math.cos(rad), y: cy - r * Math.sin(rad) };
}

// Thermometer gauge — unchanged visual from the original page, just no
// longer hardcoded: fill height is driven by (value, range, isStaleReading)
// props instead of module-level state.
function ThermometerGauge({ value, range, isStaleReading }) {
  const pct = Math.max(0, Math.min(100,
    (((value ?? range.min) - range.min) / (range.max - range.min)) * 100
  ));
  const color = isStaleReading ? '#9ca3af' : '#dc2626';
  return (
    <svg width="70" height="220" viewBox="0 0 70 220">
      <rect x="25" y="10" width="20" height="160" rx="10" fill="none" stroke="#1f2937" strokeWidth="3" />
      <circle cx="35" cy="195" r="22" fill="none" stroke="#1f2937" strokeWidth="3" />
      <circle cx="35" cy="195" r="17" fill={color} />
      <rect x="30" y={170 - (140 * pct / 100)} width="10" height={140 * pct / 100 + 15} rx="5" fill={color} />
      {[0, 25, 50, 75, 100].map(tickPct => (
        <line key={tickPct}
          x1="46" y1={170 - (140 * tickPct / 100)}
          x2="52" y2={170 - (140 * tickPct / 100)}
          stroke="#9ca3af" strokeWidth="1.5" />
      ))}
    </svg>
  );
}

// Pressure gauge — deliberately NOT a thermometer: a semicircular analog
// dial with tick marks and a needle sweeping from range.min (left, 180°)
// through the top (90°) to range.max (right, 0°).
function PressureGauge({ value, range, isStaleReading }) {
  const pct   = Math.max(0, Math.min(1, ((value ?? range.min) - range.min) / (range.max - range.min)));
  const angle = 180 - pct * 180;
  const color = isStaleReading ? '#9ca3af' : '#dc2626';
  const cx = 100, cy = 108, rTrack = 84, rNeedle = 76;
  const arcStart = polarPoint(cx, cy, rTrack, 180);
  const arcEnd   = polarPoint(cx, cy, rTrack, 0);
  const needle   = polarPoint(cx, cy, rNeedle, angle);
  return (
    <svg width="200" height="120" viewBox="0 0 200 120">
      {/* Background track */}
      <path d={`M ${arcStart.x} ${arcStart.y} A ${rTrack} ${rTrack} 0 0 1 ${arcEnd.x} ${arcEnd.y}`}
        fill="none" stroke="#e5e7eb" strokeWidth="10" strokeLinecap="round" />
      {/* Tick marks every 25% of range */}
      {[0, 25, 50, 75, 100].map(tickPct => {
        const a  = 180 - (tickPct / 100) * 180;
        const p1 = polarPoint(cx, cy, rTrack + 3, a);
        const p2 = polarPoint(cx, cy, rTrack - 9, a);
        return <line key={tickPct} x1={p1.x} y1={p1.y} x2={p2.x} y2={p2.y} stroke="#9ca3af" strokeWidth="2" />;
      })}
      {/* Needle */}
      <line x1={cx} y1={cy} x2={needle.x} y2={needle.y} stroke={color} strokeWidth="3" strokeLinecap="round" />
      <circle cx={cx} cy={cy} r="7" fill={color} />
    </svg>
  );
}

// Shared live-reading card — mirrors the original thermometer card exactly
// (machine name, sensor label, big value+unit, LIVE/STALE badge, "Updated
// HH:MM:SS IST"), parameterized so both the temperature and pressure cards
// use the identical layout and only the gauge SVG differs.
function SensorReadingCard({ machineName, sensorLabel, value, unit, decimals, isStaleReading, lastUpdated, gauge }) {
  return (
    <div style={{
      background: '#fff', border: '1px solid #e5e7eb', borderRadius: 16,
      padding: '32px 40px', display: 'flex', alignItems: 'center', gap: 40, flex: 1,
    }}>
      <div style={{ flexShrink: 0 }}>{gauge}</div>
      <div style={{ flex: 1 }}>
        <div style={{ fontSize: 18, fontWeight: 700, color: '#111827', marginBottom: 8 }}>
          {machineName}
        </div>
        <div style={{ fontSize: 13, color: '#6b7280', marginBottom: 4 }}>
          {sensorLabel}
        </div>
        <div style={{
          fontSize: 56, fontWeight: 700, lineHeight: 1,
          color: isStaleReading ? '#9ca3af' : '#dc2626',
          marginBottom: 12,
        }}>
          {value != null ? value.toFixed(decimals) : '—'}
          <span style={{ fontSize: 24, fontWeight: 400, marginLeft: 4 }}>{unit}</span>
        </div>

        {isStaleReading ? (
          <span style={{
            background: '#fef3c7', color: '#92400e', padding: '4px 12px',
            borderRadius: 6, fontSize: 12, fontWeight: 600,
          }}>STALE</span>
        ) : value != null ? (
          <span style={{
            background: '#dcfce7', color: '#166534', padding: '4px 12px',
            borderRadius: 6, fontSize: 12, fontWeight: 600,
          }}>● LIVE</span>
        ) : null}

        <div style={{ fontSize: 12, color: '#9ca3af', marginTop: 10 }}>
          {lastUpdated ? `Updated ${toIST(lastUpdated)} IST` : 'No data yet'}
        </div>
      </div>
    </div>
  );
}

function TemperatureAndPressureDetail({ token, onLogout, initialMachineId = null, onBack = null }) {
  // Fleet-wide live tags — same endpoint /machines/live already uses to
  // group readings by machine_id. Eligible machines (selector options) and
  // the selected machine's live values are both derived from this one poll.
  const [liveByMachine, setLiveByMachine] = useState([]);
  const [selectedMachineId, setSelectedMachineId] = useState(initialMachineId);

  const [hours, setHours]           = useState(1);
  const [histData, setHistData]     = useState(null);
  const [histLoading, setHistLoading] = useState(true);

  const [tempView, setTempView]     = useState('chart'); // 'chart' | 'table'
  const [logDate, setLogDate]       = useState(() => {
    // Default to current operational day: if before 9am IST, use yesterday
    const now = new Date();
    const istHour = (now.getUTCHours() + 5) % 24 + (now.getUTCMinutes() >= 30 ? 0.5 : 0);
    const d = new Date(now);
    if (istHour < 9) d.setDate(d.getDate() - 1);
    return d.toISOString().slice(0, 10);
  });
  const [logRows, setLogRows]       = useState([]);
  const [logLoading, setLogLoading] = useState(false);

  const TIME_WINDOWS = [1, 3, 6, 12, 24];

  // Poll /machines/live for the selector list + selected machine's live tags.
  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    const fetchLive = () => {
      apiFetch('/machines/live', token)
        .then(data => { if (!cancelled) setLiveByMachine(Array.isArray(data) ? data : []); })
        .catch(() => {});
    };
    fetchLive();
    const id = setInterval(fetchLive, 10_000);
    return () => { cancelled = true; clearInterval(id); };
  }, [token]);

  // Machines with at least one of (temperature, pressure) — no hardcoded IDs.
  // The machine opened from the board stays selectable even if its sensor is
  // currently silent (outside /machines/live's 10-minute window).
  const eligibleMachines = liveByMachine.filter(
    m => m.tags?.temperature != null || m.tags?.pressure != null
      || (initialMachineId != null && m.machine_id === initialMachineId)
  );

  // Default/keep selection valid as the eligible list changes.
  useEffect(() => {
    if (eligibleMachines.length === 0) return;
    const stillEligible = eligibleMachines.some(m => m.machine_id === selectedMachineId);
    if (selectedMachineId == null || !stillEligible) {
      setSelectedMachineId(eligibleMachines[0].machine_id);
    }
    // eligibleMachines is derived fresh every render; comparing by id above
    // keeps this from looping once a valid selection is set.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveByMachine, selectedMachineId]);

  const selectedMachine = liveByMachine.find(m => m.machine_id === selectedMachineId);
  const hasTemp     = selectedMachine?.tags?.temperature != null;
  const hasPressure = selectedMachine?.tags?.pressure != null;
  const isStaleReading = isStale(selectedMachine?.last_updated);

  // History — generic /machines/{id}/history, same endpoint JetDetail uses,
  // now merging tags across every component instance the machine owns.
  useEffect(() => {
    if (!token || selectedMachineId == null) return;
    let cancelled = false;
    setHistLoading(true);
    apiFetch(`/machines/${selectedMachineId}/history?hours=${hours}`, token)
      .then(data => { if (!cancelled) { setHistData(data); setHistLoading(false); } })
      .catch(() => { if (!cancelled) setHistLoading(false); });
    return () => { cancelled = true; };
  }, [token, selectedMachineId, hours]);

  const histRows = histData?.data || [];
  const tempChartData     = histRows.map(d => ({ time: fmtIST24(d.bucket), value: d.tags?.temperature }));
  const pressureChartData = histRows.map(d => ({ time: fmtIST24(d.bucket), value: d.tags?.pressure }));
  // Cap displayed x-axis labels at ~8 regardless of window length, per the
  // "reduce tick count rather than shrink font" requirement.
  const tickInterval = Math.max(0, Math.ceil(histRows.length / 8) - 1);

  // Table View — combined 5-min-avg log for the selected machine's
  // operational day, one column per sensor the machine actually has.
  // Reuses the SAME generic /machines/{id}/sensor-log?tag=... endpoint for
  // whichever tags are present — not a second hardcoded endpoint.
  useEffect(() => {
    if (!token || tempView !== 'table' || selectedMachineId == null) return;
    if (!hasTemp && !hasPressure) { setLogRows([]); return; }
    let cancelled = false;
    setLogLoading(true);

    const calls = [];
    if (hasTemp) calls.push(
      apiFetch(`/machines/${selectedMachineId}/sensor-log?tag=temperature&date=${logDate}`, token)
        .then(data => ({ tag: 'temperature', data }))
    );
    if (hasPressure) calls.push(
      apiFetch(`/machines/${selectedMachineId}/sensor-log?tag=pressure&date=${logDate}`, token)
        .then(data => ({ tag: 'pressure', data }))
    );

    Promise.all(calls)
      .then(results => {
        if (cancelled) return;
        const merged = {};
        results.forEach(({ tag, data }) => {
          (data.readings || []).forEach(r => {
            if (!merged[r.timestamp]) merged[r.timestamp] = { time: r.time, timestamp: r.timestamp };
            merged[r.timestamp][tag] = r.avg_value;
          });
        });
        setLogRows(Object.values(merged).sort((a, b) => a.timestamp.localeCompare(b.timestamp)));
        setLogLoading(false);
      })
      .catch(() => { if (!cancelled) setLogLoading(false); });

    return () => { cancelled = true; };
  }, [token, tempView, logDate, selectedMachineId, hasTemp, hasPressure]);

  function downloadSensorPdf(tag) {
    const url = `/api/machines/${selectedMachineId}/sensor-log/pdf?tag=${tag}&date=${logDate}`;
    fetch(url, { headers: { Authorization: `Bearer ${token}` } })
      .then(res => res.blob())
      .then(blob => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        const slug = (selectedMachine?.machine_name || 'machine').toLowerCase().replace(/\s+/g, '-');
        a.download = `mevion-${slug}-${tag}-${logDate}.pdf`;
        a.click();
      });
  }

  return (
    <div style={{ padding: '24px 32px', maxWidth: 1200, margin: '0 auto' }}>

      {onBack && (
        <button onClick={onBack} style={{
          padding: '6px 14px', borderRadius: 6, fontSize: 13, marginBottom: 12,
          background: 'transparent', color: '#6b7280', border: '1px solid #e5e7eb', cursor: 'pointer',
        }}>← Back to board</button>
      )}
      <h2 style={{ fontSize: 20, fontWeight: 700, marginBottom: 16, color: '#1f2937' }}>
        Temperature & Pressure Monitor
      </h2>

      {/* Machine selector — lists every machine with temperature and/or pressure */}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 20 }}>
        <span style={{ fontSize: 13, color: '#6b7280' }}>Machine:</span>
        {eligibleMachines.length === 0 ? (
          <span style={{ fontSize: 13, color: '#9ca3af' }}>No machines with temperature/pressure sensors yet.</span>
        ) : (
          <select
            value={selectedMachineId ?? ''}
            onChange={e => setSelectedMachineId(parseInt(e.target.value))}
            style={{ padding: '6px 12px', borderRadius: 6, border: '1px solid #e5e7eb',
              fontSize: 13, color: '#1f2937', fontWeight: 600 }}
          >
            {eligibleMachines.map(m => (
              <option key={m.machine_id} value={m.machine_id}>{m.machine_name}</option>
            ))}
          </select>
        )}
      </div>

      {selectedMachine && (
        <>
          {/* Live reading cards — side by side; only sensors present on this
              machine render a card, so a single-sensor machine gets one
              full-width card rather than an empty placeholder. */}
          <div style={{ display: 'flex', gap: 24, marginBottom: 24 }}>
            {hasTemp && (
              <SensorReadingCard
                machineName={selectedMachine.machine_name}
                sensorLabel="Current Temperature"
                value={selectedMachine.tags.temperature}
                unit="°C"
                decimals={0}
                isStaleReading={isStaleReading}
                lastUpdated={selectedMachine.last_updated}
                gauge={<ThermometerGauge value={selectedMachine.tags.temperature} range={TEMP_RANGE} isStaleReading={isStaleReading} />}
              />
            )}
            {hasPressure && (
              <SensorReadingCard
                machineName={selectedMachine.machine_name}
                sensorLabel="Current Pressure"
                value={selectedMachine.tags.pressure}
                unit="kg/cm²"
                decimals={2}
                isStaleReading={isStaleReading}
                lastUpdated={selectedMachine.last_updated}
                gauge={<PressureGauge value={selectedMachine.tags.pressure} range={PRESSURE_RANGE} isStaleReading={isStaleReading} />}
              />
            )}
          </div>

          {/* Time window selector — controls both trend charts */}
          <div style={{ display: 'flex', gap: 4, marginBottom: 16 }}>
            {TIME_WINDOWS.map(h => (
              <button key={h} onClick={() => setHours(h)} style={{
                padding: '5px 14px', borderRadius: 6, fontSize: 13,
                background: hours === h ? C.red : 'transparent',
                color:      hours === h ? '#fff' : '#6b7280',
                border:     `1px solid ${hours === h ? C.red : '#e5e7eb'}`,
                cursor: 'pointer', fontWeight: hours === h ? 600 : 400,
              }}>{h}h</button>
            ))}
          </div>

          {/* View toggle — applies to both sensors at once */}
          <div style={{ display: 'flex', gap: 4, marginBottom: 12 }}>
            {[['chart','Chart View'],['table','Table View']].map(([val,label]) => (
              <button key={val} onClick={() => setTempView(val)} style={{
                padding: '6px 16px', borderRadius: 6, fontSize: 13,
                background: tempView === val ? C.red : 'transparent',
                color:      tempView === val ? '#fff' : '#6b7280',
                border:     `1px solid ${tempView === val ? C.red : '#e5e7eb'}`,
                cursor: 'pointer', fontWeight: tempView === val ? 600 : 400,
              }}>{label}</button>
            ))}
          </div>

          {/* Trend charts — side by side; hard requirement, not a toggle */}
          {tempView === 'chart' && (
            <div style={{ display: 'flex', gap: 24 }}>
              {hasTemp && (
                <div style={{ flex: 1, background: '#fff', border: '1px solid #e5e7eb', borderRadius: 16, padding: 24 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, color: '#374151', marginBottom: 16 }}>
                    Temperature Trend — last {hours}h
                  </div>
                  {histLoading ? (
                    <div style={{ color: '#9ca3af', padding: 40, textAlign: 'center' }}>Loading...</div>
                  ) : tempChartData.every(d => d.value == null) ? (
                    <div style={{ color: '#9ca3af', padding: 40, textAlign: 'center' }}>
                      No temperature data for this period.
                    </div>
                  ) : (
                    <ResponsiveContainer width="100%" height={260}>
                      <AreaChart data={tempChartData} margin={{ top: 4, right: 8, left: 0, bottom: 4 }}>
                        <defs>
                          <linearGradient id="tempGradient" x1="0" y1="0" x2="0" y2="1">
                            <stop offset="5%" stopColor="#dc2626" stopOpacity={0.35}/>
                            <stop offset="95%" stopColor="#dc2626" stopOpacity={0.02}/>
                          </linearGradient>
                        </defs>
                        <CartesianGrid strokeDasharray="3 3" stroke="#f3f4f6" vertical={false} />
                        <XAxis dataKey="time" tick={{ fill: '#9ca3af', fontSize: 11 }} interval={tickInterval} />
                        <YAxis tick={{ fill: '#9ca3af', fontSize: 11 }}
                          tickFormatter={v => `${Math.round(v)}°`} domain={['dataMin - 3', 'dataMax + 3']} />
                        <Tooltip
                          contentStyle={{ background: '#fff', border: '1px solid #e5e7eb', borderRadius: 8, fontSize: 12 }}
                          formatter={(val) => [`${val}°C`, 'Temperature']}
                        />
                        <Area type="monotone" dataKey="value" stroke="#dc2626"
                          strokeWidth={2.5} fill="url(#tempGradient)" />
                      </AreaChart>
                    </ResponsiveContainer>
                  )}
                </div>
              )}
              {hasPressure && (
                <div style={{ flex: 1, background: '#fff', border: '1px solid #e5e7eb', borderRadius: 16, padding: 24 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, color: '#374151', marginBottom: 16 }}>
                    Pressure Trend — last {hours}h
                  </div>
                  {histLoading ? (
                    <div style={{ color: '#9ca3af', padding: 40, textAlign: 'center' }}>Loading...</div>
                  ) : pressureChartData.every(d => d.value == null) ? (
                    <div style={{ color: '#9ca3af', padding: 40, textAlign: 'center' }}>
                      No pressure data for this period.
                    </div>
                  ) : (
                    <ResponsiveContainer width="100%" height={260}>
                      <AreaChart data={pressureChartData} margin={{ top: 4, right: 8, left: 0, bottom: 4 }}>
                        <defs>
                          <linearGradient id="pressureGradient" x1="0" y1="0" x2="0" y2="1">
                            <stop offset="5%" stopColor="#dc2626" stopOpacity={0.35}/>
                            <stop offset="95%" stopColor="#dc2626" stopOpacity={0.02}/>
                          </linearGradient>
                        </defs>
                        <CartesianGrid strokeDasharray="3 3" stroke="#f3f4f6" vertical={false} />
                        <XAxis dataKey="time" tick={{ fill: '#9ca3af', fontSize: 11 }} interval={tickInterval} />
                        <YAxis tick={{ fill: '#9ca3af', fontSize: 11 }}
                          tickFormatter={v => `${Math.round(v * 100) / 100}`} domain={['dataMin - 0.2', 'dataMax + 0.2']} />
                        <Tooltip
                          contentStyle={{ background: '#fff', border: '1px solid #e5e7eb', borderRadius: 8, fontSize: 12 }}
                          formatter={(val) => [`${val} kg/cm²`, 'Pressure']}
                        />
                        <Area type="monotone" dataKey="value" stroke="#dc2626"
                          strokeWidth={2.5} fill="url(#pressureGradient)" />
                      </AreaChart>
                    </ResponsiveContainer>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Table View — one combined table, columns for whichever sensors exist */}
          {tempView === 'table' && (
            <div style={{ background: '#fff', border: '1px solid #e5e7eb', borderRadius: 16, padding: 24 }}>
              <div style={{
                display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center',
                justifyContent: 'space-between', marginBottom: 16,
              }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <span style={{ fontSize: 13, color: '#6b7280' }}>Operational day:</span>
                  <input type="date" value={logDate} onChange={e => setLogDate(e.target.value)}
                    style={{ padding: '5px 10px', borderRadius: 6, border: '1px solid #e5e7eb',
                      fontSize: 13, color: '#1f2937' }} />
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  {hasTemp && (
                    <button onClick={() => downloadSensorPdf('temperature')} style={{
                      padding: '6px 16px', borderRadius: 6, fontSize: 13, fontWeight: 600,
                      background: C.red, color: '#fff', border: 'none', cursor: 'pointer',
                    }}>Download Temperature PDF</button>
                  )}
                  {hasPressure && (
                    <button onClick={() => downloadSensorPdf('pressure')} style={{
                      padding: '6px 16px', borderRadius: 6, fontSize: 13, fontWeight: 600,
                      background: C.red, color: '#fff', border: 'none', cursor: 'pointer',
                    }}>Download Pressure PDF</button>
                  )}
                </div>
              </div>

              {logLoading ? (
                <div style={{ color: '#9ca3af', padding: 40, textAlign: 'center' }}>Loading...</div>
              ) : logRows.length === 0 ? (
                <div style={{ color: '#9ca3af', padding: 40, textAlign: 'center' }}>
                  No readings for this operational day.
                </div>
              ) : (
                <div style={{ overflowX: 'auto', maxHeight: 500, overflowY: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                    <thead>
                      <tr style={{ position: 'sticky', top: 0, background: '#fff' }}>
                        <th style={{ padding: '8px 12px', textAlign: 'left', color: '#6b7280',
                          borderBottom: '1px solid #e5e7eb' }}>Time</th>
                        {hasTemp && (
                          <th style={{ padding: '8px 12px', textAlign: 'right', color: '#6b7280',
                            borderBottom: '1px solid #e5e7eb' }}>Avg °C</th>
                        )}
                        {hasPressure && (
                          <th style={{ padding: '8px 12px', textAlign: 'right', color: '#6b7280',
                            borderBottom: '1px solid #e5e7eb' }}>Avg kg/cm²</th>
                        )}
                      </tr>
                    </thead>
                    <tbody>
                      {logRows.map((r, i) => (
                        <tr key={r.timestamp} style={{ background: i % 2 === 0 ? 'transparent' : '#f9fafb' }}>
                          <td style={{ padding: '6px 12px', color: '#1f2937' }}>{r.time}</td>
                          {hasTemp && (
                            <td style={{ padding: '6px 12px', textAlign: 'right', color: '#dc2626', fontWeight: 600 }}>
                              {r.temperature ?? '—'}
                            </td>
                          )}
                          {hasPressure && (
                            <td style={{ padding: '6px 12px', textAlign: 'right', color: '#dc2626', fontWeight: 600 }}>
                              {r.pressure ?? '—'}
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/* ═══════════════════════════════════════════════════════════════
   TEMPERATURE & PRESSURE BOARD — tile grid for the office screen
   (1080p, read from 2-3 m). One tile per machine that has a pressure
   and/or temperature sensor.

   Data: fresh values + running/idle state come from Fleet's own
   /machines/live poll (passed in as `fleet`, so this tab can never disagree
   with the Fleet tiles); membership, last-seen fallback, 1 h sparkline,
   shift peak and the hysteresis alarm state come from GET /pressure/board.
   The previous page (gauges, trend charts, log table, PDF) is kept as
   TemperatureAndPressureDetail and opens when a tile is clicked.
═══════════════════════════════════════════════════════════════ */

// Fallback only, used if /pressure/board is unreachable. The board response
// carries the real thresholds (single source: services/alert_scheduler.py).
const PRESSURE_FALLBACK_ALERT = 2.5;
const PRESSURE_FALLBACK_CLEAR = 2.4;
const SPARK_GAP_MS = 3 * 60_000;   // break the line across outages instead of interpolating

const parseUtcMs = (s) => new Date(s.endsWith('Z') ? s : s + 'Z').getTime();
const timeIST24 = (ms) =>
  new Date(ms).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour12: false });

function PressureSparkline({ points, limit, color }) {
  const nowMs = Date.now();
  const startMs = nowMs - 60 * 60_000;
  const pts = (points || []).map(p => ({ x: parseUtcMs(p.t), v: p.v })).filter(p => p.x >= startMs);
  if (pts.length < 2) {
    return <div style={{ fontSize: 11, color: '#9ca3af', alignSelf: 'center' }}>no 1 h history</div>;
  }
  const ymax = Math.max(limit * 1.2, Math.max(...pts.map(p => p.v)) * 1.1);
  const X = x => ((x - startMs) / (nowMs - startMs)) * 100;
  const Y = v => 40 - (v / ymax) * 40;
  const segs = [];
  let cur = [];
  pts.forEach((p, i) => {
    if (i > 0 && p.x - pts[i - 1].x > SPARK_GAP_MS) { segs.push(cur); cur = []; }
    cur.push(p);
  });
  segs.push(cur);
  return (
    <svg viewBox="0 0 100 40" preserveAspectRatio="none" style={{ width: '100%', height: '100%', display: 'block' }}>
      <line x1="0" x2="100" y1={Y(limit)} y2={Y(limit)} stroke="#f87171" strokeWidth="1"
        strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />
      {segs.map((seg, i) => (
        <polyline key={i} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
          points={(seg.length === 1 ? [seg[0], { x: seg[0].x + 40_000, v: seg[0].v }] : seg)
            .map(p => `${X(p.x).toFixed(2)},${Y(p.v).toFixed(2)}`).join(' ')} />
      ))}
    </svg>
  );
}

// Merge one /pressure/board machine with its Fleet live row into display state.
function buildPressureTile(bm, live, limit, clear) {
  const liveTags = live?.last_updated ? (live.tags || {}) : {};
  const hasPressure = !!bm.pressure;
  const hasTemp = !!bm.temperature;

  const pVal = hasPressure ? (liveTags.pressure ?? bm.pressure.value) : null;
  const pTs  = hasPressure ? bm.pressure.timestamp : null;
  const pStale = hasPressure && (pVal == null || !pTs || isStale(pTs));

  const tVal = hasTemp ? (liveTags.temperature ?? bm.temperature.value) : null;
  const tTs  = hasTemp ? bm.temperature.timestamp : null;
  const tStale = hasTemp && (tVal == null || !tTs || isStale(tTs));

  const state = live ? getMachineState(live) : 'NO_DATA';

  // Hysteresis, same rule as check_pressure_alerts(): > limit alarms,
  // <= clear releases, anything in between keeps the previous state. The
  // previous state is the server's replay; the fresh live value moves it.
  let alarm = !!bm.alarm_active;
  if (!pStale && pVal != null) {
    if (pVal > limit) alarm = true;
    else if (pVal <= clear) alarm = false;
  }
  if (pStale) alarm = false;   // an old reading must not hold an alarm

  let kind;
  if (hasPressure) {
    if (pVal == null && !pTs) kind = 'nodata';
    else if (pStale)          kind = 'stale';
    else if (alarm)           kind = 'alarm';
    else if (state === 'STOPPED') kind = 'idle';
    else                      kind = 'normal';
  } else {
    kind = tStale ? 'stale' : (state === 'STOPPED' ? 'idle' : 'normal');
  }

  const alarmMin = alarm && bm.above_since
    ? Math.max(0, Math.floor((Date.now() - parseUtcMs(bm.above_since)) / 60_000)) : 0;

  return {
    id: bm.machine_id, name: bm.machine_name, model: live?.model || '',
    hasPressure, hasTemp, pVal, pTs, pStale, tVal, tTs, tStale,
    kind, alarm, alarmMin, alarmTruncated: !!bm.above_since_truncated,
    // A running machine reading exactly 0.0 usually means the 4-20 mA loop is
    // open (read_ai8ch_pressure clamps < 4 mA to 0.0), not "no pressure".
    zeroWarn: state === 'RUNNING' && pVal === 0 && !pStale,
    peak: bm.shift_peak, spark: bm.sparkline || [],
    rank: kind === 'alarm' ? 0 : kind === 'normal' ? 1 : 2,
  };
}

const PRESSURE_TILE_STYLE = {
  alarm:  { border: C.red,     bg: '#FFF1F2', value: C.red },
  normal: { border: C.running, bg: C.white,   value: C.text },
  idle:   { border: C.stopped, bg: '#FAFAFA', value: '#9ca3af' },
  stale:  { border: C.stopped, bg: '#FAFAFA', value: '#9ca3af' },
  nodata: { border: C.stopped, bg: '#FAFAFA', value: '#9ca3af' },
};

function PressureTile({ tile, limit, onClick }) {
  const st = PRESSURE_TILE_STYLE[tile.kind];
  const badge = tile.kind === 'alarm'
    ? { text: 'ABOVE LIMIT', bg: C.red, fg: '#fff' }
    : tile.kind === 'idle'  ? { text: 'Idle', bg: '#E5E7EB', fg: '#6b7280' }
    : tile.kind === 'stale' ? { text: `Last seen ${lastSeenText(tile.pTs || tile.tTs)}`, bg: '#E5E7EB', fg: '#6b7280' }
    : tile.kind === 'nodata' ? { text: 'No data', bg: '#E5E7EB', fg: '#6b7280' }
    : null;
  return (
    <div onClick={onClick} title="Click for trend, log and PDF" style={{
      background: st.bg, border: `1px solid ${C.border}`, borderLeft: `6px solid ${st.border}`,
      borderRadius: 10, padding: '10px 14px', cursor: 'pointer', overflow: 'hidden',
      display: 'flex', flexDirection: 'column', minHeight: 0,
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 26, fontWeight: 800, color: C.text, lineHeight: 1.1 }}>{tile.name}</div>
          <div style={{ fontSize: 13, color: C.muted }}>{tile.model}</div>
        </div>
        {badge && (
          <span style={{
            background: badge.bg, color: badge.fg, borderRadius: 6, padding: '3px 8px',
            fontSize: 14, fontWeight: 700, whiteSpace: 'nowrap',
          }}>{badge.text}</span>
        )}
      </div>

      <div style={{ display: 'flex', gap: 12, flex: 1, minHeight: 0, alignItems: 'stretch', marginTop: 4 }}>
        <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', flexShrink: 0 }}>
          {tile.hasPressure && (
            <div style={{ fontSize: 64, fontWeight: 800, lineHeight: 1, color: st.value,
              fontVariantNumeric: 'tabular-nums', letterSpacing: -1 }}>
              {tile.pVal != null ? tile.pVal.toFixed(2) : '—'}
              <span style={{ fontSize: 15, fontWeight: 500, color: C.muted, marginLeft: 4, letterSpacing: 0 }}>kg/cm²</span>
            </div>
          )}
          {tile.kind === 'alarm' && (
            <div style={{ fontSize: 17, fontWeight: 700, color: C.red, marginTop: 2 }}>
              above limit for {tile.alarmTruncated ? '≥ ' : ''}{tile.alarmMin} min
            </div>
          )}
          {tile.zeroWarn && (
            <div title="Reads exactly 0.0 kg/cm² while the machine is running — the 4-20 mA loop may be open or the sensor failed" style={{ fontSize: 14, fontWeight: 700, color: '#92400E', background: '#FEF3C7',
              borderRadius: 5, padding: '2px 6px', marginTop: 3, alignSelf: 'flex-start' }}>
              ⚠ 0.0 while running
            </div>
          )}
          {tile.hasTemp && (
            <div style={{ fontSize: 26, fontWeight: 700, marginTop: 4,
              color: tile.tStale ? '#9ca3af' : C.text, fontVariantNumeric: 'tabular-nums' }}>
              {tile.tStale
                ? <span style={{ fontSize: 14, fontWeight: 600 }}>Temp: last seen {lastSeenText(tile.tTs)}</span>
                : <>{tile.tVal.toFixed(1)}<span style={{ fontSize: 13, fontWeight: 500, color: C.muted, marginLeft: 3 }}>°C</span></>}
            </div>
          )}
        </div>

        {tile.hasPressure && (
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' }}>
            <div style={{ flex: 1, minHeight: 28, maxHeight: 70 }}>
              <PressureSparkline points={tile.spark} limit={limit}
                color={tile.kind === 'alarm' ? C.red : tile.kind === 'normal' ? C.running : '#9ca3af'} />
            </div>
            <div style={{ fontSize: 13, color: C.muted, marginTop: 3, textAlign: 'right' }}>
              1 h · peak this shift{' '}
              <b style={{ color: tile.peak != null && tile.peak > limit ? C.red : C.text }}>
                {tile.peak != null ? tile.peak.toFixed(2) : '—'}
              </b>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function TemperatureAndPressurePage({ token, onLogout, fleet = [], fleetLoading = false, fleetError = null }) {
  const [board, setBoard]           = useState(null);
  const [boardError, setBoardError] = useState(null);
  const [boardAt, setBoardAt]       = useState(null);
  const [fleetAt, setFleetAt]       = useState(null);
  const [detailId, setDetailId]     = useState(null);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    const load = () => {
      apiFetch('/pressure/board', token)
        .then(data => { if (!cancelled) { setBoard(data); setBoardError(null); setBoardAt(Date.now()); } })
        .catch(e => {
          if (cancelled) return;
          if (e.status === 401) { onLogout(); return; }
          setBoardError(e.message || 'Board data unavailable');   // keep last good board
        });
    };
    load();
    const id = setInterval(load, POLL_MS);
    return () => { cancelled = true; clearInterval(id); };
  }, [token, onLogout]);

  useEffect(() => { setFleetAt(Date.now()); }, [fleet]);

  if (detailId != null) {
    return <TemperatureAndPressureDetail token={token} onLogout={onLogout}
      initialMachineId={detailId} onBack={() => setDetailId(null)} />;
  }

  const limit = board?.alert_threshold ?? PRESSURE_FALLBACK_ALERT;
  const clear = board?.clear_threshold ?? PRESSURE_FALLBACK_CLEAR;
  const liveById = Object.fromEntries((fleet || []).map(m => [m.machine_id, m]));

  // If the board endpoint is down, still show every machine that Fleet can see
  // a pressure/temperature tag for (values only, no sparkline/peak).
  const boardMachines = board
    ? board.machines
    : (fleet || []).filter(m => m.tags?.pressure != null || m.tags?.temperature != null).map(m => ({
        machine_id: m.machine_id, machine_name: m.machine_name,
        pressure: m.tags.pressure != null ? { value: m.tags.pressure, timestamp: m.last_updated } : null,
        temperature: m.tags.temperature != null ? { value: m.tags.temperature, timestamp: m.last_updated } : null,
        alarm_active: false, above_since: null, above_since_truncated: false, shift_peak: null, sparkline: [],
      }));

  const tiles = boardMachines
    .map(bm => buildPressureTile(bm, liveById[bm.machine_id], limit, clear))
    .sort((a, b) => a.rank - b.rank || (b.pVal ?? -1) - (a.pVal ?? -1));

  const sensors   = tiles.filter(t => t.hasPressure);
  const reporting = sensors.filter(t => !t.pStale && t.pVal != null);
  const alarmCnt  = tiles.filter(t => t.kind === 'alarm').length;
  const highest   = reporting.reduce((best, t) => (best == null || t.pVal > best.pVal ? t : best), null);
  const updatedMs = Math.max(boardAt || 0, fleetAt || 0) || null;

  const rows = Math.max(4, Math.ceil(tiles.length / 4));
  const statBox = { background: C.white, border: `1px solid ${C.border}`, borderRadius: 10, padding: '8px 16px' };
  const statLabel = { fontSize: 14, color: C.muted, fontWeight: 600 };
  const statVal = { fontSize: 30, fontWeight: 800, lineHeight: 1.15, fontVariantNumeric: 'tabular-nums' };

  return (
    <div className="pb-wrap">
      <style>{`
        body{margin:0}   /* only while the board is mounted: index.html has no reset, so the default 8px body margin + the root's min-height:100vh would force a page scrollbar */
        .pb-wrap{display:flex;flex-direction:column;gap:12px;height:calc(100vh - 116px);min-height:560px}
        @media(min-width:1480px){.pb-wrap{width:calc(100vw - 48px);position:relative;left:50%;transform:translateX(-50%)}}
        .pb-grid{flex:1;min-height:0;display:grid;gap:12px;overflow-y:auto;
          grid-template-columns:repeat(4,minmax(0,1fr));
          grid-template-rows:repeat(var(--pb-rows),minmax(190px,1fr))}
        @media(max-width:960px){
          .pb-wrap{height:auto}
          .pb-grid{grid-template-columns:repeat(2,minmax(0,1fr));grid-template-rows:none;grid-auto-rows:minmax(200px,auto)}
        }
      `}</style>

      <div style={{ display: 'flex', gap: 12, alignItems: 'stretch', flexWrap: 'wrap' }}>
        <div style={{ ...statBox, flex: '1 1 160px' }}>
          <div style={statLabel}>Pressure sensors reporting</div>
          <div style={{ ...statVal, color: sensors.length && reporting.length < sensors.length ? C.amber : C.text }}>
            {reporting.length}/{sensors.length}
          </div>
        </div>
        <div style={{ ...statBox, flex: '1 1 160px' }}>
          <div style={statLabel}>Above {limit.toFixed(1)} kg/cm²</div>
          <div style={{ ...statVal, color: alarmCnt > 0 ? C.red : C.text }}>{alarmCnt}</div>
        </div>
        <div style={{ ...statBox, flex: '2 1 240px' }}>
          <div style={statLabel}>Highest pressure</div>
          <div style={statVal}>
            {highest ? <>{highest.pVal.toFixed(2)}
              <span style={{ fontSize: 14, fontWeight: 500, color: C.muted }}> kg/cm² · </span>{highest.name}</> : '—'}
          </div>
        </div>
        <div style={{
          flex: '1 1 200px', borderRadius: 10, padding: '8px 16px', display: 'flex',
          flexDirection: 'column', justifyContent: 'center',
          background: alarmCnt > 0 ? '#FFF1F2' : reporting.length ? '#F0FDF4' : '#F3F4F6',
          border: `1px solid ${alarmCnt > 0 ? '#FECACA' : reporting.length ? '#BBF7D0' : C.border}`,
        }}>
          <div style={{ fontSize: 28, fontWeight: 800,
            color: alarmCnt > 0 ? C.red : reporting.length ? C.running : C.muted }}>
            {alarmCnt > 0 ? `${alarmCnt} above limit` : reporting.length ? 'All normal' : 'No data'}
          </div>
          <div style={{ fontSize: 14, color: C.muted }}>
            Updated {updatedMs ? timeIST24(updatedMs) : '—'} IST
            {board ? ` · Shift ${board.shift}` : ''}
          </div>
        </div>
      </div>

      {(boardError || fleetError) && (
        <div style={{ background: '#FFFBEB', border: '1px solid #FDE68A', borderRadius: 8,
          padding: '6px 12px', fontSize: 13, color: '#92400E' }}>
          ⚠ {boardError ? `Trend/peak data unavailable (${boardError}) — showing live values only.` : `Live data: ${fleetError}`}
        </div>
      )}

      {tiles.length === 0 ? (
        <div style={{ textAlign: 'center', padding: 60, color: '#9ca3af' }}>
          {(!board && !boardError) || (fleetLoading && !board)
            ? 'Loading pressure board…'
            : boardError && !board
              ? `Could not load sensors: ${boardError}`
              : 'No machines have a pressure or temperature sensor configured.'}
        </div>
      ) : (
        <div className="pb-grid" style={{ '--pb-rows': rows }}>
          {tiles.map(t => (
            <PressureTile key={t.id} tile={t} limit={limit} onClick={() => setDetailId(t.id)} />
          ))}
        </div>
      )}
    </div>
  );
}

/* ═══════════════════════════════════════════════════════════════
   WATER PAGE — flowmeter totalizer consumption. Eligibility-driven
   machine selector (tags?.flow_totalizer != null), same pattern as
   TemperatureAndPressurePage — no hardcoded Jet 11, so a future
   flowmeter machine (e.g. Jet 12) appears automatically with no
   frontend change. Calls the existing GET /machines/{id}/water/
   consumption endpoint — no new backend work.
═══════════════════════════════════════════════════════════════ */

// Badge shown in place of a number whenever a window/bucket's status isn't
// "ok". Reuses SensorReadingCard's amber STALE styling for "anomaly" (visual
// consistency), but the wording deliberately does NOT say "gateway offline"
// or similar — an anomaly here is a single implausible flowmeter reading
// (torn read or meter reset) rejected by the backend's plausibility check,
// not a live outage, and should not read with that urgency.
function WaterStatusBadge({ status }) {
  if (status === 'future') {
    return (
      <span style={{ background: '#f3f4f6', color: '#6b7280', padding: '4px 10px',
        borderRadius: 6, fontSize: 12, fontWeight: 600 }}>
        Not yet complete
      </span>
    );
  }
  if (status === 'no_data') {
    return (
      <span style={{ background: '#f3f4f6', color: '#6b7280', padding: '4px 10px',
        borderRadius: 6, fontSize: 12, fontWeight: 600 }}>
        No data
      </span>
    );
  }
  if (status === 'anomaly') {
    return (
      <span
        title="A flowmeter reading used for this total looked implausible (e.g. a meter reset or a bad read) and was rejected — this is a data-quality flag, not a gateway outage. It resolves automatically once fresh readings are available."
        style={{ background: '#fef3c7', color: '#92400e', padding: '4px 10px',
          borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: 'help' }}
      >
        Anomaly (stale data, resolving automatically)
      </span>
    );
  }
  return null;
}

function WaterSummaryCard({ label, window }) {
  return (
    <div style={{
      background: '#fff', border: '1px solid #e5e7eb', borderRadius: 12,
      padding: '20px 24px', flex: 1, minWidth: 180,
    }}>
      <div style={{ fontSize: 13, color: '#6b7280', marginBottom: 10, fontWeight: 600 }}>
        {label}
      </div>
      {window?.status === 'ok' ? (
        <div style={{ fontSize: 28, fontWeight: 700, color: '#111827' }}>
          {fmt(window.liters, 1)}
          <span style={{ fontSize: 15, fontWeight: 400, marginLeft: 4, color: '#6b7280' }}>L</span>
        </div>
      ) : (
        <div style={{ marginTop: 2 }}>
          <WaterStatusBadge status={window?.status} />
        </div>
      )}
    </div>
  );
}

// Compare view's own, slower cadence. A side-by-side glance number doesn't
// need the single-card's 10s freshness, and this keeps N-machine polling
// cheap as more flowmeters get added later (today N=2) — each poll tick
// still computes a full day-range scan + 48-bucket breakdown per machine
// server-side even though Compare only displays one number, so a slower
// cadence here is the cheap mitigation until/unless a dedicated
// lightweight fleet endpoint is ever worth building.
const COMPARE_POLL_MS = 30_000;

function WaterCompareView({ token, eligibleMachines, opDate, onSelectMachine }) {
  const [consumptionByMachine, setConsumptionByMachine] = useState({}); // machine_id -> response
  const [loading, setLoading] = useState(true);

  // Stable key so this effect only restarts when the actual set of eligible
  // machine ids changes, not on every render (eligibleMachines is a fresh
  // filtered array each time).
  const machineIdsKey = eligibleMachines.map(m => m.machine_id).join(',');

  useEffect(() => {
    if (!token || eligibleMachines.length === 0) { setLoading(false); return; }
    let cancelled = false;
    const fetchAll = () => {
      Promise.all(
        eligibleMachines.map(m =>
          apiFetch(`/machines/${m.machine_id}/water/consumption?date=${opDate}`, token)
            .then(data => ({ machineId: m.machine_id, data }))
            .catch(() => ({ machineId: m.machine_id, data: null }))
        )
      ).then(results => {
        if (cancelled) return;
        const next = {};
        results.forEach(({ machineId, data }) => { next[machineId] = data; });
        setConsumptionByMachine(next);
        setLoading(false);
      });
    };
    setLoading(true);
    fetchAll();
    const id = setInterval(fetchAll, COMPARE_POLL_MS);
    return () => { cancelled = true; clearInterval(id); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, machineIdsKey, opDate]);

  if (eligibleMachines.length === 0) {
    return <div style={{ textAlign: 'center', padding: 60, color: '#9ca3af' }}>No machines with a flowmeter yet.</div>;
  }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 16 }}>
      {eligibleMachines.map(m => {
        const data = consumptionByMachine[m.machine_id];
        const sinceNow = data?.totals?.since_9am;
        return (
          <div
            key={m.machine_id}
            onClick={() => onSelectMachine(m.machine_id)}
            title="Click for full detail"
            style={{
              background: '#fff', border: '1px solid #e5e7eb', borderRadius: 12,
              padding: '20px 24px', cursor: 'pointer',
            }}
          >
            <div style={{ fontSize: 15, fontWeight: 700, color: '#111827', marginBottom: 10 }}>
              {m.machine_name}
            </div>
            <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 8, fontWeight: 600 }}>
              Since 9 AM
            </div>
            {loading && !data ? (
              <div style={{ fontSize: 13, color: '#9ca3af' }}>Loading…</div>
            ) : sinceNow?.status === 'ok' ? (
              <div style={{ fontSize: 28, fontWeight: 700, color: '#111827' }}>
                {fmt(sinceNow.liters, 1)}
                <span style={{ fontSize: 14, fontWeight: 400, marginLeft: 4, color: '#6b7280' }}>L</span>
              </div>
            ) : (
              <WaterStatusBadge status={sinceNow?.status} />
            )}
          </div>
        );
      })}
    </div>
  );
}

// Report view's status -> color/label mapping. "ok" reuses the brand red
// used for liters everywhere else in the Water tab; the other three share
// the same neutral/amber split as WaterStatusBadge for visual consistency.
const REPORT_STATUS_COLORS = { ok: C.red, future: '#d1d5db', no_data: '#d1d5db', anomaly: '#f59e0b' };
const REPORT_STATUS_LABELS = { future: 'Not yet complete', no_data: 'No data', anomaly: 'Anomaly' };

// Period label formatting — reuses the same "+Z then format in IST" idiom
// already established by fmtIST24/toIST elsewhere in this file, since the
// API returns naive-UTC timestamps with no trailing Z.
function fmtPeriodLabel(value, granularity) {
  if (!value) return '—';
  const d = new Date(value.endsWith('Z') ? value : value + 'Z');
  if (granularity === 'yearly') {
    return d.toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', year: 'numeric' });
  }
  if (granularity === 'monthly') {
    return d.toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', month: 'short', year: 'numeric' });
  }
  if (granularity === 'shift') {
    // Which shift a period is is derived purely from period_start's IST
    // hour (9 -> Shift A, 21 -> Shift B) — the backend response shape is
    // unchanged for this granularity, same as every other one.
    const istHour = parseInt(
      d.toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', hour12: false }),
      10
    );
    const dateLabel = d.toLocaleDateString('en-US', { timeZone: 'Asia/Kolkata', month: 'short', day: 'numeric' });
    return istHour === 9
      ? `${dateLabel} Shift A (09:00-21:00)`
      : `${dateLabel} Shift B (21:00-09:00)`;
  }
  return d.toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short' });
}

function WaterReportView({ token, eligibleMachines }) {
  const [machineId, setMachineId]   = useState(null);
  const [granularity, setGranularity] = useState('daily');
  const [startDate, setStartDate]   = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - 30);
    return d.toISOString().slice(0, 10);
  });
  const [endDate, setEndDate]       = useState(() => new Date().toISOString().slice(0, 10));
  const [report, setReport]         = useState(null);
  const [loading, setLoading]       = useState(false);
  const [error, setError]           = useState(null);

  useEffect(() => {
    if (eligibleMachines.length === 0) return;
    const stillEligible = eligibleMachines.some(m => m.machine_id === machineId);
    if (machineId == null || !stillEligible) {
      setMachineId(eligibleMachines[0].machine_id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eligibleMachines, machineId]);

  useEffect(() => {
    if (!token || machineId == null) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    apiFetch(`/machines/${machineId}/water/report?granularity=${granularity}&start=${startDate}&end=${endDate}`, token)
      .then(data => { if (!cancelled) { setReport(data); setLoading(false); } })
      .catch(e => { if (!cancelled) { setError(e.message || 'Failed to load report'); setLoading(false); } });
    return () => { cancelled = true; };
  }, [token, machineId, granularity, startDate, endDate]);

  function downloadPdf() {
    const url = `/api/machines/${machineId}/water/report/pdf?granularity=${granularity}&start=${startDate}&end=${endDate}`;
    fetch(url, { headers: { Authorization: `Bearer ${token}` } })
      .then(res => res.blob())
      .then(blob => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        const slug = (eligibleMachines.find(m => m.machine_id === machineId)?.machine_name || 'machine')
          .toLowerCase().replace(/\s+/g, '-');
        a.download = `mevion-${slug}-water-report-${granularity}-${startDate}-${endDate}.pdf`;
        a.click();
      });
  }

  // Non-"ok" periods plot as a 0-height bar in the status color rather than
  // a gap, so a run of "no_data"/"anomaly" periods is visually obvious next
  // to real consumption bars instead of silently looking like a missing tick.
  const chartData = (report?.periods || []).map(p => ({
    label: fmtPeriodLabel(p.period_start, granularity),
    liters: p.status === 'ok' ? p.liters : 0,
    status: p.status,
  }));

  return (
    <div>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', marginBottom: 20 }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <span style={{ fontSize: 13, color: '#6b7280' }}>Machine:</span>
          {eligibleMachines.length === 0 ? (
            <span style={{ fontSize: 13, color: '#9ca3af' }}>No machines with a flowmeter yet.</span>
          ) : (
            <select
              value={machineId ?? ''}
              onChange={e => setMachineId(parseInt(e.target.value))}
              style={{ padding: '6px 12px', borderRadius: 6, border: '1px solid #e5e7eb', fontSize: 13, fontWeight: 600 }}
            >
              {eligibleMachines.map(m => (
                <option key={m.machine_id} value={m.machine_id}>{m.machine_name}</option>
              ))}
            </select>
          )}
        </div>

        <div style={{ display: 'flex', gap: 4 }}>
          {[['daily', 'Day'], ['shift', 'Shift'], ['weekly', 'Week'], ['monthly', 'Month'], ['yearly', 'Year']].map(([val, label]) => (
            <button key={val} onClick={() => setGranularity(val)} style={{
              padding: '5px 14px', borderRadius: 6, fontSize: 13,
              background: granularity === val ? C.red : 'transparent',
              color:      granularity === val ? '#fff' : '#6b7280',
              border:     `1px solid ${granularity === val ? C.red : '#e5e7eb'}`,
              cursor: 'pointer', fontWeight: granularity === val ? 600 : 400,
            }}>{label}</button>
          ))}
        </div>

        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <span style={{ fontSize: 13, color: '#6b7280' }}>From</span>
          <input type="date" value={startDate} onChange={e => setStartDate(e.target.value)}
            style={{ padding: '5px 8px', borderRadius: 6, border: '1px solid #e5e7eb', fontSize: 13 }} />
          <span style={{ fontSize: 13, color: '#6b7280' }}>To</span>
          <input type="date" value={endDate} onChange={e => setEndDate(e.target.value)}
            style={{ padding: '5px 8px', borderRadius: 6, border: '1px solid #e5e7eb', fontSize: 13 }} />
        </div>

        <button onClick={downloadPdf} disabled={!report || report.periods.length === 0} style={{
          padding: '6px 16px', borderRadius: 6, fontSize: 13, fontWeight: 600,
          background: '#fff', color: C.red, border: `1px solid ${C.red}`,
          cursor: (report && report.periods.length > 0) ? 'pointer' : 'not-allowed',
          opacity: (report && report.periods.length > 0) ? 1 : 0.5,
        }}>Download PDF</button>
      </div>

      {eligibleMachines.length === 0 ? null : loading ? (
        <div style={{ textAlign: 'center', padding: 60, color: '#9ca3af' }}>Loading report…</div>
      ) : error ? (
        <div style={{ textAlign: 'center', padding: 60, color: C.red }}>{error}</div>
      ) : !report || report.periods.length === 0 ? (
        <div style={{ textAlign: 'center', padding: 60, color: '#9ca3af' }}>No periods in this range.</div>
      ) : (
        <>
          <div style={{ background: '#fff', border: '1px solid #e5e7eb', borderRadius: 12, padding: '20px 24px', marginBottom: 20 }}>
            <ResponsiveContainer width="100%" height={280}>
              <BarChart data={chartData}>
                <CartesianGrid strokeDasharray="3 3" stroke="#f3f4f6" />
                <XAxis dataKey="label" tick={{ fontSize: 11 }} />
                <YAxis tick={{ fontSize: 11 }} label={{ value: 'Liters', angle: -90, position: 'insideLeft', fontSize: 11 }} />
                <Tooltip formatter={(value, name, props) => {
                  const status = props.payload.status;
                  if (status !== 'ok') return [REPORT_STATUS_LABELS[status] || status, 'Status'];
                  return [`${fmt(value, 1)} L`, 'Consumption'];
                }} />
                <Bar dataKey="liters">
                  {chartData.map((entry, i) => (
                    <Cell key={i} fill={REPORT_STATUS_COLORS[entry.status] || REPORT_STATUS_COLORS.ok} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>

          <div style={{ background: '#fff', border: '1px solid #e5e7eb', borderRadius: 12, overflow: 'hidden' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr style={{ background: '#f9fafb' }}>
                  <th style={{ padding: '10px 16px', textAlign: 'left', color: '#6b7280', fontWeight: 600 }}>Period</th>
                  <th style={{ padding: '10px 16px', textAlign: 'right', color: '#6b7280', fontWeight: 600 }}>Consumption</th>
                </tr>
              </thead>
              <tbody>
                {report.periods.map((p, i) => (
                  <tr key={i} style={{ borderTop: '1px solid #f3f4f6' }}>
                    <td style={{ padding: '10px 16px' }}>{fmtPeriodLabel(p.period_start, granularity)}</td>
                    <td style={{ padding: '10px 16px', textAlign: 'right' }}>
                      {p.status === 'ok' ? (
                        <span style={{ fontWeight: 600 }}>{fmt(p.liters, 1)} L</span>
                      ) : (
                        <WaterStatusBadge status={p.status} />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

function WaterPage({ token, onLogout }) {
  // Fleet-wide live tags — same endpoint/pattern as TemperatureAndPressurePage,
  // used only to build the eligible-machine list (machines with a flowmeter).
  const [liveByMachine, setLiveByMachine] = useState([]);
  const [selectedMachineId, setSelectedMachineId] = useState(null);
  const [consumption, setConsumption] = useState(null);
  const [loading, setLoading] = useState(true);
  const [viewMode, setViewMode] = useState('single'); // 'single' | 'compare'

  // Operational day default: if before 9am IST, "today" is still yesterday's
  // operational day — identical snippet to TemperatureAndPressurePage's logDate default.
  const opDate = (() => {
    const now = new Date();
    const istHour = (now.getUTCHours() + 5) % 24 + (now.getUTCMinutes() >= 30 ? 0.5 : 0);
    const d = new Date(now);
    if (istHour < 9) d.setDate(d.getDate() - 1);
    return d.toISOString().slice(0, 10);
  })();

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    const fetchLive = () => {
      apiFetch('/machines/live', token)
        .then(data => { if (!cancelled) setLiveByMachine(Array.isArray(data) ? data : []); })
        .catch(() => {});
    };
    fetchLive();
    const id = setInterval(fetchLive, POLL_MS);
    return () => { cancelled = true; clearInterval(id); };
  }, [token]);

  // Machines with a flow_totalizer tag — no hardcoded Jet 11 (or Jet 12).
  const eligibleMachines = liveByMachine.filter(m => m.tags?.flow_totalizer != null);

  useEffect(() => {
    if (eligibleMachines.length === 0) return;
    const stillEligible = eligibleMachines.some(m => m.machine_id === selectedMachineId);
    if (selectedMachineId == null || !stillEligible) {
      setSelectedMachineId(eligibleMachines[0].machine_id);
    }
    // eligibleMachines is derived fresh every render; comparing by id above
    // keeps this from looping once a valid selection is set.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveByMachine, selectedMachineId]);

  // Poll the consumption endpoint at the same cadence as the rest of the
  // dashboard (POLL_MS) — this drives both the live "Since 9 AM" card and
  // the four summary cards below it. Only runs in Single Machine view —
  // Compare view fetches every eligible machine independently on its own
  // (slower) cadence, so this would otherwise double-poll whichever machine
  // happens to be selected while the user is looking at Compare instead.
  useEffect(() => {
    if (!token || selectedMachineId == null || viewMode !== 'single') return;
    let cancelled = false;
    const fetchConsumption = () => {
      apiFetch(`/machines/${selectedMachineId}/water/consumption?date=${opDate}`, token)
        .then(data => { if (!cancelled) { setConsumption(data); setLoading(false); } })
        .catch(() => { if (!cancelled) setLoading(false); });
    };
    setLoading(true);
    fetchConsumption();
    const id = setInterval(fetchConsumption, POLL_MS);
    return () => { cancelled = true; clearInterval(id); };
  }, [token, selectedMachineId, opDate, viewMode]);

  const selectedMachine = liveByMachine.find(m => m.machine_id === selectedMachineId);
  const sinceNow = consumption?.totals?.since_9am;

  // Compare view card click -> jump straight into Single Machine view for
  // that machine, so Compare is a glance that naturally leads into detail
  // rather than a dead end.
  const handleSelectFromCompare = (machineId) => {
    setSelectedMachineId(machineId);
    setViewMode('single');
  };

  return (
    <div style={{ padding: '24px 32px', maxWidth: 1200, margin: '0 auto' }}>

      <h2 style={{ fontSize: 20, fontWeight: 700, marginBottom: 16, color: '#1f2937' }}>
        Water Consumption
      </h2>

      {/* Single Machine / Compare / Report toggle — same pill pattern as UptimePage's view switcher */}
      <div style={{ display: 'flex', gap: 4, marginBottom: 20 }}>
        {[['single', 'Single Machine'], ['compare', 'Compare'], ['report', 'Report']].map(([val, label]) => (
          <button key={val} onClick={() => setViewMode(val)} style={{
            padding: '6px 16px', borderRadius: 6, fontSize: 13,
            background: viewMode === val ? C.red : 'transparent',
            color:      viewMode === val ? '#fff' : '#6b7280',
            border:     `1px solid ${viewMode === val ? C.red : '#e5e7eb'}`,
            cursor: 'pointer', fontWeight: viewMode === val ? 600 : 400,
          }}>{label}</button>
        ))}
      </div>

      {viewMode === 'compare' ? (
        <WaterCompareView
          token={token}
          eligibleMachines={eligibleMachines}
          opDate={opDate}
          onSelectMachine={handleSelectFromCompare}
        />
      ) : viewMode === 'report' ? (
        <WaterReportView
          token={token}
          eligibleMachines={eligibleMachines}
        />
      ) : (
        <>
          {/* Machine selector — lists every machine with a flowmeter */}
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 20 }}>
            <span style={{ fontSize: 13, color: '#6b7280' }}>Machine:</span>
            {eligibleMachines.length === 0 ? (
              <span style={{ fontSize: 13, color: '#9ca3af' }}>No machines with a flowmeter yet.</span>
            ) : (
              <select
                value={selectedMachineId ?? ''}
                onChange={e => setSelectedMachineId(parseInt(e.target.value))}
                style={{ padding: '6px 12px', borderRadius: 6, border: '1px solid #e5e7eb',
                  fontSize: 13, color: '#1f2937', fontWeight: 600 }}
              >
                {eligibleMachines.map(m => (
                  <option key={m.machine_id} value={m.machine_id}>{m.machine_name}</option>
                ))}
              </select>
            )}
          </div>

          {selectedMachine && (
            loading ? (
              <div style={{ textAlign: 'center', padding: 60, color: '#9ca3af' }}>Loading water data…</div>
            ) : !consumption ? (
              <div style={{ textAlign: 'center', padding: 60, color: '#9ca3af' }}>No data available.</div>
            ) : (
              <>
                {/* Live "Since 9 AM" card — the running total, auto-refreshing
                    with the rest of the dashboard (POLL_MS). */}
                <div style={{
                  background: '#fff', border: '1px solid #e5e7eb', borderRadius: 16,
                  padding: '32px 40px', marginBottom: 24,
                }}>
                  <div style={{ fontSize: 18, fontWeight: 700, color: '#111827', marginBottom: 8 }}>
                    {selectedMachine.machine_name}
                  </div>
                  <div style={{ fontSize: 13, color: '#6b7280', marginBottom: 4 }}>
                    Running Total — Since 9 AM
                  </div>
                  {sinceNow?.status === 'ok' ? (
                    <div style={{ fontSize: 56, fontWeight: 700, lineHeight: 1, color: '#dc2626', marginBottom: 4 }}>
                      {fmt(sinceNow.liters, 1)}
                      <span style={{ fontSize: 24, fontWeight: 400, marginLeft: 4 }}>L</span>
                    </div>
                  ) : (
                    <div style={{ marginTop: 8, marginBottom: 4 }}>
                      <WaterStatusBadge status={sinceNow?.status} />
                    </div>
                  )}
                  <div style={{ fontSize: 12, color: '#9ca3af', marginTop: 8 }}>
                    Operational day {consumption.date} (09:00 IST → now)
                  </div>
                </div>

                {/* Four fixed summary windows */}
                <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
                  <WaterSummaryCard label="Since 9 AM"             window={consumption.totals?.since_9am} />
                  <WaterSummaryCard label="Shift A (09:00–21:00)"  window={consumption.totals?.shift_a} />
                  <WaterSummaryCard label="Shift B (21:00–09:00)"  window={consumption.totals?.shift_b} />
                  <WaterSummaryCard label="Full Day (24h)"         window={consumption.totals?.full_day} />
                </div>
              </>
            )
          )}
        </>
      )}
    </div>
  );
}

/* ═══════════════════════════════════════════════════════════════
   UPTIME PAGE — Gantt timeline, heatmap calendar, OEE availability cards.
   All three read from machine_state_event via /machines/state-timeline and
   /machines/utilization-daily — never raw telemetry.
═══════════════════════════════════════════════════════════════ */

// Gantt time-range options — reuses the existing 1h/3h/6h/12h/24h button
// pattern already built for the Temperature & Pressure page, extended with
// 7d/30d since shift/day patterns matter more for a Gantt view.
const GANTT_RANGES = [
  { label: '1h', hours: 1 }, { label: '3h', hours: 3 }, { label: '6h', hours: 6 },
  { label: '12h', hours: 12 }, { label: '24h', hours: 24 },
  { label: '7d', hours: 24 * 7 }, { label: '30d', hours: 24 * 30 },
];

const HEATMAP_DAY_OPTIONS = [7, 30, 90];

// Day+time 24-hour label for longer Gantt ranges (7d/30d), where a bare
// HH:MM axis tick would be ambiguous across multiple days.
function fmtDayTime24(d) {
  return d.toLocaleString('en-GB', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

function fmtDuration(minutes) {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

// Fixed per-jet color palette — refined, non-neon hues with enough hue
// separation to stay distinguishable across 25+ rows.
const GANTT_PALETTE = [
  "#2563eb", "#db2777", "#059669", "#d97706", "#7c3aed",
  "#0891b2", "#65a30d", "#c026d3", "#0d9488", "#ea580c",
];

// Deterministic hash of machine_id -> palette index, NOT array/render order —
// a given jet keeps the same color across page loads and tabs even if the
// machines array's order or membership shifts (e.g. a machine drops out of
// the current range).
function machineColor(machineId) {
  const idx = Math.abs((machineId * 2654435761) % GANTT_PALETTE.length);
  return GANTT_PALETTE[idx];
}

// ── Gantt sub-view ─────────────────────────────────────────────────────
function GanttView({ token, onLogout }) {
  const [rangeHours, setRangeHours] = useState(24);
  const [timeline, setTimeline] = useState(null);
  const [loading, setLoading] = useState(true);
  // Tooltip state, driven by mousemove on segments/gaps — {x, y, machineName,
  // state, color, startMs, endMs} or null. Position tracks the cursor
  // directly (fixed positioning) rather than being pinned to the segment.
  const [hover, setHover] = useState(null);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    const fetchTimeline = () => {
      const to = new Date();
      const from = new Date(to.getTime() - rangeHours * 3600_000);
      apiFetch(`/machines/state-timeline?from=${from.toISOString()}&to=${to.toISOString()}`, token)
        .then(data => { if (!cancelled) { setTimeline(data); setLoading(false); } })
        .catch(e => { if (!cancelled) { setLoading(false); if (e.status === 401) onLogout(); } });
    };
    setLoading(true);
    fetchTimeline();
    const id = setInterval(fetchTimeline, 30_000);
    return () => { cancelled = true; clearInterval(id); };
  }, [token, rangeHours, onLogout]);

  const machines = timeline?.machines || [];
  const fromMs = timeline ? new Date(timeline.range_from).getTime() : 0;
  const toMs   = timeline ? new Date(timeline.range_to).getTime() : 1;
  const totalMs = Math.max(1, toMs - fromMs);
  const fmtTick = rangeHours <= 24 ? fmtIST24 : fmtDayTime24;

  return (
    <div>
      {/* Hover-grow effect for running segments — !important needed to win
          over the inline base height, same pattern as .so:hover elsewhere
          in this file. Gaps stay visually static (they're invisible; the
          tooltip itself is the hover confirmation there). */}
      <style>{`
        .gantt-seg { transition: height 0.1s, box-shadow 0.1s; }
        .gantt-seg:hover { height: 12px !important; box-shadow: 0 0 0 3px rgba(0,0,0,0.06); }
      `}</style>

      <div style={{ display: 'flex', gap: 4, marginBottom: 16 }}>
        {GANTT_RANGES.map(r => (
          <button key={r.label} onClick={() => setRangeHours(r.hours)} style={{
            padding: '5px 14px', borderRadius: 6, fontSize: 13,
            background: rangeHours === r.hours ? C.red : 'transparent',
            color:      rangeHours === r.hours ? '#fff' : '#6b7280',
            border:     `1px solid ${rangeHours === r.hours ? C.red : '#e5e7eb'}`,
            cursor: 'pointer', fontWeight: rangeHours === r.hours ? 600 : 400,
          }}>{r.label}</button>
        ))}
      </div>

      <div style={{ background: '#fff', border: '1px solid #e5e7eb', borderRadius: 16, padding: 24 }}>
        {loading ? (
          <div style={{ color: '#9ca3af', padding: 40, textAlign: 'center' }}>Loading...</div>
        ) : machines.length === 0 ? (
          <div style={{ color: '#9ca3af', padding: 40, textAlign: 'center' }}>
            No state data for this period yet.
          </div>
        ) : (
          <>
            {/* Time axis */}
            <div style={{ display: 'flex', marginLeft: 84, position: 'relative', height: 20, marginBottom: 4 }}>
              {[0, 0.2, 0.4, 0.6, 0.8, 1].map(frac => (
                <span key={frac} style={{
                  position: 'absolute', left: `${frac * 100}%`,
                  transform: frac === 1 ? 'translateX(-100%)' : frac === 0 ? 'none' : 'translateX(-50%)',
                  fontSize: 10, color: '#9ca3af', whiteSpace: 'nowrap',
                }}>
                  {fmtTick(new Date(fromMs + frac * totalMs))}
                </span>
              ))}
            </div>

            {/* Rows — hairline track, compact height so all machines fit
                without excessive scrolling */}
            <div>
              {machines.map(m => {
                const color = machineColor(m.machine_id);
                return (
                  <div key={m.machine_id} style={{ display: 'flex', alignItems: 'center', height: 32 }}>
                    <div style={{
                      width: 76, flexShrink: 0, fontSize: 12, color: '#334155',
                      fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                    }}>{m.machine_name}</div>
                    <div style={{ position: 'relative', flex: 1, height: 32 }}>
                      {/* Hairline track */}
                      <div style={{
                        position: 'absolute', top: '50%', left: 0, right: 0,
                        height: 2, background: '#eef1f4', borderRadius: 2,
                        transform: 'translateY(-50%)',
                      }} />
                      {m.intervals.map((iv, i) => {
                        const start = new Date(iv.started_at).getTime();
                        const end   = new Date(iv.ended_at).getTime();
                        const left  = Math.max(0, ((start - fromMs) / totalMs) * 100);
                        const width = Math.max(0.3, ((end - start) / totalMs) * 100);
                        const isRunning = iv.state === 'running';
                        const commonHandlers = {
                          onMouseMove: (e) => setHover({
                            x: e.clientX, y: e.clientY,
                            machineName: m.machine_name, state: iv.state, color,
                            startMs: start, endMs: end,
                          }),
                          onMouseLeave: () => setHover(null),
                        };
                        return isRunning ? (
                          <div key={i} className="gantt-seg" {...commonHandlers} style={{
                            position: 'absolute', left: `${left}%`, width: `${width}%`,
                            top: '50%', height: 8, borderRadius: 4,
                            transform: 'translateY(-50%)', cursor: 'pointer',
                            background: color,
                          }} />
                        ) : (
                          // Stopped interval — invisible, but the same
                          // clickable/hoverable height as a segment so the
                          // gap is just as easy to target.
                          <div key={i} className="gantt-gap" {...commonHandlers} style={{
                            position: 'absolute', left: `${left}%`, width: `${width}%`,
                            top: '50%', height: 14, transform: 'translateY(-50%)',
                            cursor: 'pointer', background: 'transparent',
                          }} />
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Legend — one swatch per visible machine, same color mapping as the rows */}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px 18px', marginTop: 20, paddingLeft: 84 }}>
              {machines.map(m => (
                <span key={m.machine_id} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: '#64748b' }}>
                  <span style={{ width: 14, height: 5, borderRadius: 3, background: machineColor(m.machine_id) }} />
                  {m.machine_name}
                </span>
              ))}
            </div>
          </>
        )}
      </div>

      {/* Tooltip — follows the cursor, shows exact real timestamps (not
          interpolated from percentages) and duration. */}
      {hover && (
        <div style={{
          position: 'fixed', left: hover.x, top: hover.y,
          transform: 'translate(-50%, -110%)',
          background: '#0f172a', color: '#fff', fontSize: 12,
          padding: '8px 11px', borderRadius: 8, pointerEvents: 'none',
          whiteSpace: 'nowrap', zIndex: 100, boxShadow: '0 4px 16px rgba(0,0,0,0.18)',
        }}>
          <div style={{ fontWeight: 600, marginBottom: 2 }}>{hover.machineName}</div>
          <div>
            <span style={{
              display: 'inline-block', width: 6, height: 6, borderRadius: '50%', marginRight: 5,
              background: hover.state === 'running' ? hover.color : '#64748b',
            }} />
            {hover.state === 'running' ? 'Running' : 'Stopped'}: {fmtDayTime24(new Date(hover.startMs))} – {fmtDayTime24(new Date(hover.endMs))}
          </div>
          <div style={{ color: '#94a3b8', marginTop: 2 }}>
            {fmtDuration((hover.endMs - hover.startMs) / 60000)}
          </div>
        </div>
      )}
    </div>
  );
}

// ── Heatmap sub-view ───────────────────────────────────────────────────
// GitHub-contribution-graph color scale: light grey (no/low utilization) to
// dark green (high utilization) — same visual concept, deliberately separate
// from the Gantt's exact-timing detail (spots slow multi-week trends instead).
function heatmapColor(pct) {
  if (pct <= 0)   return '#ebedf0';
  if (pct < 25)   return '#c6e6c3';
  if (pct < 50)   return '#7bc96f';
  if (pct < 75)   return '#39a935';
  return '#196127';
}

function HeatmapView({ token, onLogout }) {
  const [days, setDays] = useState(30);
  const [fleetData, setFleetData] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    setLoading(true);
    const to = new Date();
    const from = new Date(to); from.setDate(from.getDate() - (days - 1));
    const toDate = to.toISOString().slice(0, 10);
    const fromDate = from.toISOString().slice(0, 10);
    apiFetch(`/machines/utilization-daily?from_date=${fromDate}&to_date=${toDate}`, token)
      .then(data => { if (!cancelled) { setFleetData(data); setLoading(false); } })
      .catch(e => { if (!cancelled) { setLoading(false); if (e.status === 401) onLogout(); } });
    return () => { cancelled = true; };
  }, [token, days, onLogout]);

  const machines = fleetData?.machines || [];

  return (
    <div>
      <div style={{ display: 'flex', gap: 4, marginBottom: 16 }}>
        {HEATMAP_DAY_OPTIONS.map(d => (
          <button key={d} onClick={() => setDays(d)} style={{
            padding: '5px 14px', borderRadius: 6, fontSize: 13,
            background: days === d ? C.red : 'transparent',
            color:      days === d ? '#fff' : '#6b7280',
            border:     `1px solid ${days === d ? C.red : '#e5e7eb'}`,
            cursor: 'pointer', fontWeight: days === d ? 600 : 400,
          }}>{d}d</button>
        ))}
      </div>

      <div style={{ background: '#fff', border: '1px solid #e5e7eb', borderRadius: 16, padding: 24 }}>
        {loading ? (
          <div style={{ color: '#9ca3af', padding: 40, textAlign: 'center' }}>Loading...</div>
        ) : machines.length === 0 ? (
          <div style={{ color: '#9ca3af', padding: 40, textAlign: 'center' }}>
            No utilization data for this period yet.
          </div>
        ) : (
          <div style={{ overflowX: 'auto', WebkitOverflowScrolling: 'touch' }}>
            <div style={{ display: 'inline-block', minWidth: '100%' }}>
              {machines.map(m => (
                <div key={m.machine_id} style={{ display: 'flex', alignItems: 'center', marginBottom: 3 }}>
                  <div style={{
                    width: 110, flexShrink: 0, fontSize: 11, color: '#374151',
                    fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  }}>{m.machine_name}</div>
                  <div style={{ display: 'flex', gap: 2 }}>
                    {m.daily_rows.map(row => (
                      <div key={row.operational_day}
                        title={`${row.operational_day.slice(0, 10)}: ${row.utilization_pct}% (${fmtDuration(row.running_minutes)} running)`}
                        style={{
                          width: 14, height: 14, borderRadius: 3,
                          background: heatmapColor(row.utilization_pct),
                        }}
                      />
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 16, fontSize: 11, color: '#6b7280' }}>
          <span>Less</span>
          {[0, 20, 40, 60, 90].map(pct => (
            <div key={pct} style={{ width: 12, height: 12, borderRadius: 3, background: heatmapColor(pct) }} />
          ))}
          <span>More</span>
        </div>
      </div>
    </div>
  );
}

// ── OEE availability cards sub-view ────────────────────────────────────
function OEECardsView({ token, onLogout }) {
  const [period, setPeriod] = useState('today'); // 'today' | 'week'
  const [sortOrder, setSortOrder] = useState('worst'); // 'worst' | 'best'
  const [fleetData, setFleetData] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    setLoading(true);
    const to = new Date();
    const from = new Date(to);
    if (period === 'week') from.setDate(from.getDate() - 6);
    const toDate = to.toISOString().slice(0, 10);
    const fromDate = from.toISOString().slice(0, 10);
    apiFetch(`/machines/utilization-daily?from_date=${fromDate}&to_date=${toDate}`, token)
      .then(data => { if (!cancelled) { setFleetData(data); setLoading(false); } })
      .catch(e => { if (!cancelled) { setLoading(false); if (e.status === 401) onLogout(); } });
    return () => { cancelled = true; };
  }, [token, period, onLogout]);

  const cards = (fleetData?.machines || []).map(m => {
    const running = m.daily_rows.reduce((a, r) => a + r.running_minutes, 0);
    const elapsed = m.daily_rows.reduce((a, r) => a + r.elapsed_minutes, 0);
    const availability = elapsed > 0 ? (running / elapsed) * 100 : 0;
    return { machine_id: m.machine_id, machine_name: m.machine_name, running, elapsed, availability };
  });
  cards.sort((a, b) => sortOrder === 'worst' ? a.availability - b.availability : b.availability - a.availability);

  return (
    <div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginBottom: 16, justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', gap: 4 }}>
          {[['today', 'Today'], ['week', 'This Week']].map(([val, label]) => (
            <button key={val} onClick={() => setPeriod(val)} style={{
              padding: '5px 14px', borderRadius: 6, fontSize: 13,
              background: period === val ? C.red : 'transparent',
              color:      period === val ? '#fff' : '#6b7280',
              border:     `1px solid ${period === val ? C.red : '#e5e7eb'}`,
              cursor: 'pointer', fontWeight: period === val ? 600 : 400,
            }}>{label}</button>
          ))}
        </div>
        <div style={{ display: 'flex', gap: 4 }}>
          {[['worst', 'Worst first'], ['best', 'Best first']].map(([val, label]) => (
            <button key={val} onClick={() => setSortOrder(val)} style={{
              padding: '5px 14px', borderRadius: 6, fontSize: 13,
              background: sortOrder === val ? '#374151' : 'transparent',
              color:      sortOrder === val ? '#fff' : '#6b7280',
              border:     `1px solid ${sortOrder === val ? '#374151' : '#e5e7eb'}`,
              cursor: 'pointer', fontWeight: sortOrder === val ? 600 : 400,
            }}>{label}</button>
          ))}
        </div>
      </div>

      {loading ? (
        <div style={{ color: '#9ca3af', padding: 40, textAlign: 'center' }}>Loading...</div>
      ) : cards.length === 0 ? (
        <div style={{ color: '#9ca3af', padding: 40, textAlign: 'center' }}>
          No utilization data for this period yet.
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 14 }}>
          {cards.map(c => {
            // Same availability color convention already used in the Analytics
            // summary table (utilisation_pct >= 70 green / >= 40 amber / red).
            const color = c.availability >= 70 ? '#16a34a' : c.availability >= 40 ? '#d97706' : '#dc2626';
            return (
              <div key={c.machine_id} style={{
                background: '#fff', border: '1px solid #e5e7eb', borderRadius: 12, padding: '16px 18px',
              }}>
                <div style={{ fontSize: 13, fontWeight: 700, color: '#111827', marginBottom: 8 }}>
                  {c.machine_name}
                </div>
                <div style={{ fontSize: 28, fontWeight: 800, color, fontVariantNumeric: 'tabular-nums' }}>
                  {c.availability.toFixed(0)}<span style={{ fontSize: 14, fontWeight: 400 }}>%</span>
                </div>
                <div style={{ fontSize: 11, color: '#9ca3af', marginTop: 6 }}>
                  {fmtDuration(c.running)} / {fmtDuration(c.elapsed)}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ── Machine Log sub-view ───────────────────────────────────────────────
// Operator-accountability view: one machine, one operational day, full
// running/stopped history. Reuses the same /machines/{id}/state-timeline
// endpoint GanttView uses — no new JSON endpoint — just computes from/to as
// the selected date's 09:00-IST-to-09:00-IST bounds instead of GanttView's
// "now minus N hours" math.
function MachineLogView({ token, onLogout }) {
  const [selectedMachineId, setSelectedMachineId] = useState(MACHINES[0].id);
  const [logDate, setLogDate] = useState(() => {
    // Default to current operational day: if before 9am IST, use yesterday
    // — identical snippet to TemperatureAndPressurePage's logDate default.
    const now = new Date();
    const istHour = (now.getUTCHours() + 5) % 24 + (now.getUTCMinutes() >= 30 ? 0.5 : 0);
    const d = new Date(now);
    if (istHour < 9) d.setDate(d.getDate() - 1);
    return d.toISOString().slice(0, 10);
  });
  const [timeline, setTimeline] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    setLoading(true);

    // Selected date's operational day: 09:00 IST -> 09:00 IST next day,
    // expressed as UTC ISO instants for the existing state-timeline endpoint.
    const [y, mo, da] = logDate.split('-').map(Number);
    const fromUtc = new Date(Date.UTC(y, mo - 1, da, 3, 30, 0)); // 09:00 IST = 03:30 UTC
    const toUtc = new Date(fromUtc.getTime() + 24 * 3600_000);

    apiFetch(`/machines/${selectedMachineId}/state-timeline?from=${fromUtc.toISOString()}&to=${toUtc.toISOString()}`, token)
      .then(data => { if (!cancelled) { setTimeline(data); setLoading(false); } })
      .catch(e => { if (!cancelled) { setLoading(false); if (e.status === 401) onLogout(); } });

    return () => { cancelled = true; };
  }, [token, selectedMachineId, logDate, onLogout]);

  const intervals = timeline?.intervals || [];

  // Summary stats — computed client-side from the same intervals the table renders.
  let runningMin = 0, stoppedMin = 0, stoppageCount = 0, longestStopMin = 0;
  intervals.forEach(iv => {
    const minutes = (new Date(iv.ended_at) - new Date(iv.started_at)) / 60000;
    if (iv.state === 'running') {
      runningMin += minutes;
    } else {
      stoppedMin += minutes;
      stoppageCount += 1;
      longestStopMin = Math.max(longestStopMin, minutes);
    }
  });

  function downloadStateLogPdf() {
    const url = `/api/machines/${selectedMachineId}/state-log/pdf?date=${logDate}`;
    fetch(url, { headers: { Authorization: `Bearer ${token}` } })
      .then(res => res.blob())
      .then(blob => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        const machineName = MACHINES.find(m => m.id === selectedMachineId)?.name || 'machine';
        const slug = machineName.toLowerCase().replace(/\s+/g, '-');
        a.download = `mevion-${slug}-machine-log-${logDate}.pdf`;
        a.click();
      });
  }

  return (
    <div>
      <div style={{
        display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center',
        justifyContent: 'space-between', marginBottom: 16,
      }}>
        <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <span style={{ fontSize: 13, color: '#6b7280' }}>Machine:</span>
            <select
              value={selectedMachineId}
              onChange={e => setSelectedMachineId(parseInt(e.target.value))}
              style={{ padding: '6px 12px', borderRadius: 6, border: '1px solid #e5e7eb',
                fontSize: 13, color: '#1f2937', fontWeight: 600 }}
            >
              {/* Full MACHINES list, unfiltered — every monitored machine shows
                  here regardless of whether it has state data for this date,
                  deliberately different from GanttView's/TemperatureAndPressurePage's
                  "only machines with data" selectors. */}
              {MACHINES.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <span style={{ fontSize: 13, color: '#6b7280' }}>Date:</span>
            <input type="date" value={logDate} onChange={e => setLogDate(e.target.value)}
              style={{ padding: '5px 10px', borderRadius: 6, border: '1px solid #e5e7eb',
                fontSize: 13, color: '#1f2937' }} />
          </div>
        </div>
        <button onClick={downloadStateLogPdf} style={{
          padding: '6px 16px', borderRadius: 6, fontSize: 13, fontWeight: 600,
          background: C.red, color: '#fff', border: 'none', cursor: 'pointer',
        }}>Download PDF</button>
      </div>

      {loading ? (
        <div style={{ color: '#9ca3af', padding: 40, textAlign: 'center' }}>Loading...</div>
      ) : intervals.length === 0 ? (
        <div style={{ color: '#9ca3af', padding: 40, textAlign: 'center' }}>
          No state data for this machine on this date.
        </div>
      ) : (
        <>
          {/* Summary row */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 14, marginBottom: 20 }}>
            {[
              { label: 'Total Running', value: fmtDuration(runningMin), color: '#16a34a' },
              { label: 'Total Stopped', value: fmtDuration(stoppedMin), color: '#dc2626' },
              { label: 'Stoppage Events', value: String(stoppageCount), color: '#1f2937' },
              { label: 'Longest Stop', value: fmtDuration(longestStopMin), color: '#d97706' },
            ].map(stat => (
              <div key={stat.label} style={{ background: '#fff', border: '1px solid #e5e7eb', borderRadius: 12, padding: '16px 18px' }}>
                <div style={{ fontSize: 11, color: '#9ca3af', marginBottom: 6, fontWeight: 500, textTransform: 'uppercase', letterSpacing: 0.5 }}>
                  {stat.label}
                </div>
                <div style={{ fontSize: 22, fontWeight: 800, color: stat.color, fontVariantNumeric: 'tabular-nums' }}>
                  {stat.value}
                </div>
              </div>
            ))}
          </div>

          {/* Interval table */}
          <div style={{ background: '#fff', border: '1px solid #e5e7eb', borderRadius: 16, padding: 24 }}>
            <div style={{ overflowX: 'auto', maxHeight: 500, overflowY: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead>
                  <tr style={{ position: 'sticky', top: 0, background: '#fff' }}>
                    <th style={{ padding: '8px 12px', textAlign: 'left', color: '#6b7280', borderBottom: '1px solid #e5e7eb' }}>Status</th>
                    <th style={{ padding: '8px 12px', textAlign: 'left', color: '#6b7280', borderBottom: '1px solid #e5e7eb' }}>Start</th>
                    <th style={{ padding: '8px 12px', textAlign: 'left', color: '#6b7280', borderBottom: '1px solid #e5e7eb' }}>End</th>
                    <th style={{ padding: '8px 12px', textAlign: 'right', color: '#6b7280', borderBottom: '1px solid #e5e7eb' }}>Duration</th>
                  </tr>
                </thead>
                <tbody>
                  {intervals.map((iv, i) => {
                    const start = new Date(iv.started_at);
                    const end = new Date(iv.ended_at);
                    const minutes = (end - start) / 60000;
                    const isRunning = iv.state === 'running';
                    return (
                      <tr key={i} style={{ background: i % 2 === 0 ? 'transparent' : '#f9fafb' }}>
                        <td style={{ padding: '8px 12px' }}>
                          <span style={{
                            fontSize: 10, fontWeight: 700, letterSpacing: 0.5,
                            background: isRunning ? '#22c55e' : '#dc2626', color: '#fff',
                            padding: '2px 8px', borderRadius: 4,
                          }}>{isRunning ? 'RUNNING' : 'STOPPED'}</span>
                        </td>
                        <td style={{ padding: '8px 12px', color: '#1f2937' }}>{fmtDayTime24(start)}</td>
                        <td style={{ padding: '8px 12px', color: '#1f2937' }}>{fmtDayTime24(end)}</td>
                        <td style={{ padding: '8px 12px', textAlign: 'right', color: '#374151', fontWeight: 600 }}>
                          {fmtDuration(minutes)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function UptimePage({ token, onLogout }) {
  const [view, setView] = useState('gantt'); // 'gantt' | 'heatmap' | 'oee' | 'log'

  return (
    <div style={{ padding: '24px 32px', maxWidth: 1200, margin: '0 auto' }}>
      <h2 style={{ fontSize: 20, fontWeight: 700, marginBottom: 16, color: '#1f2937' }}>
        Machine Uptime
      </h2>

      <div style={{ display: 'flex', gap: 4, marginBottom: 20 }}>
        {[['gantt', 'Gantt Timeline'], ['heatmap', 'Heatmap Calendar'], ['oee', 'OEE Cards'], ['log', 'Machine Log']].map(([val, label]) => (
          <button key={val} onClick={() => setView(val)} style={{
            padding: '6px 16px', borderRadius: 6, fontSize: 13,
            background: view === val ? C.red : 'transparent',
            color:      view === val ? '#fff' : '#6b7280',
            border:     `1px solid ${view === val ? C.red : '#e5e7eb'}`,
            cursor: 'pointer', fontWeight: view === val ? 600 : 400,
          }}>{label}</button>
        ))}
      </div>

      {view === 'gantt'   && <GanttView token={token} onLogout={onLogout} />}
      {view === 'heatmap' && <HeatmapView token={token} onLogout={onLogout} />}
      {view === 'oee'     && <OEECardsView token={token} onLogout={onLogout} />}
      {view === 'log'     && <MachineLogView token={token} onLogout={onLogout} />}
    </div>
  );
}

/* ═══════════════════════════════════════════════════════════════
   APP ROOT
═══════════════════════════════════════════════════════════════ */
export default function App() {
  const [page, setPage]   = useState("login");
  const [token, setToken] = useState(null);
  const [sel, setSel]     = useState(null);

  const logout = () => { setToken(null); setPage("login"); setSel(null); };

  if (page === "login")
    return <LoginPage onLogin={t => { setToken(t); setPage("fleet"); }}/>;

  if (page === "fleet")
    return (
      <FleetDashboard
        token={token}
        onLogout={logout}
        onSelect={m => { setSel(m); setPage("detail"); }}
      />
    );

  if (page === "detail" && sel)
    return (
      <JetDetail
        machine={sel} token={token}
        onBack={() => { setSel(null); setPage("fleet"); }}
        onLogout={logout}
      />
    );

  return <LoginPage onLogin={t => { setToken(t); setPage("fleet"); }}/>;
}
