// dsh-computer-use · native worker (stage-0)
//
// A single-file, self-contained C# 5 console program — deliberately C# 5
// because the only compiler guaranteed to exist on every Windows box is the
// legacy csc.exe at %windir%\Microsoft.NET\Framework64\v4.0.30319, which is
// frozen at C# 5 / .NET 4.5 reference assemblies. No SDK, no node-gyp, no
// network. Speaks NDJSON over stdio: one {"op","args"} per line in, one
// {"id","ok","data"|"error"} per line out; first line out is the ready event.
//
// References: System.Drawing, System.Web.Extensions, UIAutomationClient,
//             UIAutomationTypes (resolved from the GAC by full path).
//
// Safety model: the worker is a faithful actuator. Policy (approvals,
// blacklists, masking) lives in the DSH plugin / MCP gate layers. Worker-side
// guards: exact physical Ctrl+Esc for manual pause, event-driven human ownership,
// and accepted-input cleanup. Physical takeover during actuation yields until three seconds quiet.

using System;
using System.Collections.Generic;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime; // AsBuffer: byte[] -> WinRT IBuffer
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Automation.Text;
using System.Windows.Forms; // Clipboard (watch out: bare Point stays our own struct)
// Inbox OCR (zero external dependencies): the union Windows.winmd ships in lib/core/winmd.
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;
using Windows.Media.Ocr;
using Windows.Graphics.Imaging;

namespace DshComputerUse.Worker
{
    // On-demand cadence: one monotonic timestamp, no timer, history list or disk writes.
    // Only a successfully displayed cue advances the sliding three-minute window.
    public sealed class PreparationCadence
    {
        public const int FullMs = 1000, RepeatMs = 100, RepeatWindowMs = 180000;
        long lastShown = -1;
        public int Duration(long now)
        { long previous = Interlocked.Read(ref lastShown); return previous >= 0 && now >= previous && now - previous < RepeatWindowMs ? RepeatMs : FullMs; }
        public void Presented(long now) { Interlocked.Exchange(ref lastShown, now); }
    }

    // A live cycle observes physical holds; actuation or an explicit scene hold can start a handoff.
    // Once yielded, three quiet seconds with no held input returns control to the agent.
    public sealed class HumanInputState
    {
        public const int SustainedMs = 2000, IdleMs = 3000;
        readonly object sync = new object();
        readonly HashSet<int> held = new HashSet<int>();
        readonly Dictionary<int, int> releasedSamples = new Dictionary<int, int>();
        readonly HashSet<int> injectedTouched = new HashSet<int>();
        bool enabled, acting, seen;
        string phase = "idle", lastKind = "none";
        long first, last, revision, burst, stateSeq;
        long lastKeyboard = -1;
        // Hook events have already excluded our own injected input and pointer jitter.
        // Count only the part of the quiet interval not covered by the visible cue.
        public int QuietRemaining(long now, bool activation)
        {
            lock (sync) {
                long delay = seen ? 500 - Math.Max(0, now - last) : 0;
                if (activation && lastKeyboard >= 0)
                    delay = Math.Max(delay, 1000 - Math.Max(0, now - lastKeyboard));
                return (int)Math.Max(0, delay);
            }
        }
        int reconciledReleases;
        public string Phase { get { lock (sync) { return phase; } } }
        public long Revision { get { lock (sync) { return revision; } } }
        public bool Active { get { lock (sync) { return phase != "idle"; } } }
        public bool HasHeld { get { lock (sync) { return held.Count != 0; } } }
        public string LastKind { get { lock (sync) { return lastKind; } } }
        public bool Held(int vk)
        {
            lock (sync)
            {
                if (held.Contains(vk)) return true;
                if (vk == 0x10) return held.Contains(0xA0) || held.Contains(0xA1);
                if (vk == 0x11) return held.Contains(0xA2) || held.Contains(0xA3);
                if (vk == 0x12) return held.Contains(0xA4) || held.Contains(0xA5);
                if (vk == 0xA0 || vk == 0xA1) return held.Contains(0x10);
                if (vk == 0xA2 || vk == 0xA3) return held.Contains(0x11);
                if (vk == 0xA4 || vk == 0xA5) return held.Contains(0x12);
                return false;
            }
        }
        public void Enable(bool on, long now)
        {
            lock (sync)
            {
                if (enabled == on) return;
                enabled = on; stateSeq++;
                if (!on) { phase = "idle"; acting = false; }
            }
        }
        public void SetActing(bool on, long now)
        {
            lock (sync)
            {
                if (acting != on) { acting = on; stateSeq++; }
                // Do not replay earlier ordinary activity. A key/button still physically
                // held does need ownership before we can inject a conflicting chord.
                if (on && enabled && phase == "idle" && held.Count > 0)
                { last = now; revision++; stateSeq++; Start(now); }
            }
        }
        void Start(long now) { phase = "yielding"; first = now; if (!seen) last = now; burst++; }
        public void Record(int key, bool down, bool up, long now) { Record(key, down, up, now, false); }
        /// Pointer jitter is filtered before this call. The protection flag includes both
        /// actual injection and a retained scene hold; free observation never takes ownership.
        public void Record(int key, bool down, bool up, long now, bool deliberate)
        {
            lock (sync)
            {
                bool continued = held.Count > 0 || (seen && now - last < IdleMs);
                stateSeq++;
                lastKind = key == 0 ? "pointer-or-wheel" : key <= 6 ? "button" : "keyboard";
                if (key != 0) {
                    if (down) held.Add(key); if (up) held.Remove(key);
                    releasedSamples.Remove(key); injectedTouched.Remove(key);
                }
                seen = true; last = now;
                if (key > 6) lastKeyboard = now;
                if (!enabled || (phase == "idle" && !acting)) return;
                revision++;
                if (phase == "idle" || !continued) Start(now);
                if (now - first >= SustainedMs) phase = "waiting";
            }
        }
        public void Tick(long now)
        {
            lock (sync)
            {
                if (!enabled || phase == "idle") return;
                if (held.Count == 0 && now - last >= IdleMs) { phase = "idle"; stateSeq++; return; }
                if (held.Count > 0 && now - first >= SustainedMs && phase != "waiting") { phase = "waiting"; stateSeq++; }
            }
        }
        public void NoteInjected(int key)
        {
            // An injected UP can make async state look released while a human
            // still physically holds the same key. Never reconcile that case.
            lock (sync) {
                foreach (int tracked in held)
                    if (tracked == key || ModifierFamily(tracked) != 0 && ModifierFamily(tracked) == ModifierFamily(key) ||
                        (tracked == 1 || tracked == 2) && (key == 1 || key == 2))
                    { injectedTouched.Add(tracked); releasedSamples.Remove(tracked); }
            }
        }
        static int ModifierFamily(int key)
        { return key == 0x10 || key == 0xA0 || key == 0xA1 ? 0x10 : key == 0x11 || key == 0xA2 || key == 0xA3 ? 0x11 : key == 0x12 || key == 0xA4 || key == 0xA5 ? 0x12 : 0; }
        public static bool AsyncButtonMayBeDown(int key, bool swapped, Func<int, bool> isDown)
        {
            // Async state names PHYSICAL buttons. With swapped primary/secondary
            // semantics, require BOTH physical buttons up before repairing either
            // history entry; never infer the low-level hook's mapping from a UI label.
            return swapped && (key == 1 || key == 2) ? isDown(1) || isDown(2) : isDown(key);
        }
        public int ReconcileReleased(Func<int, bool> isDown, bool trusted, long now)
        {
            lock (sync) {
                if (!trusted) { releasedSamples.Clear(); return 0; }
                int removed = 0;
                foreach (int key in held.ToArray()) {
                    if (injectedTouched.Contains(key) || isDown(key)) { releasedSamples.Remove(key); continue; }
                    int count; releasedSamples.TryGetValue(key, out count);
                    if (++count < 3) { releasedSamples[key] = count; continue; }
                    held.Remove(key); releasedSamples.Remove(key); removed++;
                }
                if (removed > 0) {
                    // This is fresh release evidence, not permission from elapsed
                    // time: still require the full quiet interval after this point.
                    last = now; seen = true; lastKind = "reconciled-release";
                    reconciledReleases += removed; revision++; stateSeq++;
                }
                return removed;
            }
        }
        public object Snapshot(long now)
        {
            lock (sync) return Program.Dict("phase", phase, "active", phase != "idle",
                "revision", revision, "stateSeq", stateSeq, "burst", burst, "heldCount", held.Count, "lastKind", lastKind,
                "reconciledReleaseCount", reconciledReleases,
                "quietRemainingMs", phase == "idle" ? 0 : held.Count > 0 ? IdleMs : Math.Max(0, IdleMs - (now - last)),
                "sustainedMs", SustainedMs, "idleMs", IdleMs);
        }
    }

    // Domain ownership survives renderer failures and visibility changes. Glow
    // only reads this state; cycle/operation lifecycle explicitly changes it.
    public static class SceneControl
    {
        static volatile bool acting, holding;
        public static bool Acting { get { return acting; } }
        public static bool Holding { get { return holding; } }
        public static void SetHolding(bool on)
        {
            holding = on && Panic.CycleLit && !Panic.Exited && !Panic.Stopped && !Panic.Engaged;
            Panic.UpdateInputProtection();
        }
        public static void BeginActuation() { acting = true; SetHolding(true); }
        public static void EndActuation() { acting = false; Panic.UpdateInputProtection(); }
        public static void Reset() { acting = holding = false; Panic.UpdateInputProtection(); }
    }

    // The UAC secure desktop (and the lock screen) is the ONE surface automation must never
    // reach — Windows enforces that itself. The honest addition (human request 2026-11-04)
    // is to NOTICE the switch, refuse to dispatch while it stands, tell the human exactly
    // what to do, and auto-continue the moment the normal desktop is back. Detection is an
    // OpenInputDesktop probe: while the secure desktop is up, an unprivileged thread cannot
    // open the input desktop at all. Transitions are confirmed over consecutive misses so a
    // single hiccup never pauses dispatch, and one success clears the state immediately.
    public sealed class SecureDesktopWatch
    {
        public const int ConfirmMisses = 3;
        readonly object sync = new object();
        bool active; int misses;
        public bool Active { get { lock (sync) { return active; } } }
        /// Returns true only on a STATE TRANSITION; the caller audits and notifies those alone.
        public bool Observe(bool reachable)
        {
            lock (sync)
            {
                if (reachable)
                {
                    misses = 0;
                    if (!active) return false;
                    active = false;
                    return true;      // secured -> normal: dispatch may resume
                }
                if (active) return false;
                if (++misses < ConfirmMisses) return false;
                active = true;
                return true;         // normal -> secured
            }
        }
    }

    // Sum only physical displacement, rebasing every injected cursor event. Agent
    // motion cannot turn a 1-pixel hand tremor into a takeover. Back-and-forth jitter
    // cancels rather than accumulating path length; a deliberate 16-pixel move yields.
    public sealed class PointerHandoffTolerance
    {
        public const int DistancePx = 16, BurstGapMs = 250;
        readonly object sync = new object();
        bool seen;
        int x, y;
        long dx, dy, lastPhysical;
        public void Reset(int px, int py)
        { lock (sync) { seen = true; x = px; y = py; dx = dy = 0; lastPhysical = 0; } }
        public bool Record(int px, int py, bool physical, bool acting, bool yielded, long now)
        {
            lock (sync)
            {
                long mx = seen ? (long)px - x : 0, my = seen ? (long)py - y : 0;
                x = px; y = py; seen = true;
                if (!physical) return false;
                if (!acting && !yielded) { dx = dy = 0; lastPhysical = now; return false; }
                if (mx == 0 && my == 0) return false;
                if (yielded) return true;
                if (now - lastPhysical > BurstGapMs) dx = dy = 0;
                lastPhysical = now; dx += mx; dy += my;
                return dx * dx + dy * dy >= DistancePx * DistancePx;
            }
        }
    }

    // A temporary pause is an explicit, single-use claim. No clock grants permission.
    public sealed class RecoveryPermit
    {
        public string Id = Guid.NewGuid().ToString("N");
        public long Target, InputVersion;
        public uint Pid, InputTick;
        public bool Observed;
        public string Problem(string id, bool live, bool exited, bool stopped, long input,
            uint tick, bool targetExists, long foreground, uint pid)
        {
            if (id != Id || string.IsNullOrEmpty(id)) return "pause credential changed";
            if (!live || exited || !stopped) return "pause no longer belongs to a live cycle";
            if (!Observed) return "read the current target state after this pause first";
            if (input != InputVersion || tick == 0 || tick != InputTick) return "external input occurred after the pause";
            if (Target == 0 || Pid == 0 || !targetExists || foreground != Target || pid != Pid) return "target changed or lost focus";
            return null;
        }
    }

    // Compare and delete the exact exclusively opened file, never a path checked earlier.
    public static class OwnedStopRecord
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFile(string path, uint access,
            uint share, IntPtr security, uint creation, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetFileInformationByHandle(Microsoft.Win32.SafeHandles.SafeFileHandle handle,
            int kind, ref byte value, uint size);
        public static bool TryRelease(string path, string expected, out string problem)
        {
            problem = "";
            try
            {
                using (var handle = CreateFile(path, 0x80010000u, 0, IntPtr.Zero, 3, 0, IntPtr.Zero))
                {
                    if (handle.IsInvalid) { problem = "stop unavailable or locked"; return false; }
                    using (var stream = new FileStream(handle, FileAccess.Read))
                    {
                        if (stream.Length > 8192) { problem = "stop record changed"; return false; }
                        byte[] bytes = new byte[(int)stream.Length];
                        int count = 0, read;
                        while (count < bytes.Length && (read = stream.Read(bytes, count, bytes.Length - count)) > 0) count += read;
                        if (count != bytes.Length || Encoding.UTF8.GetString(bytes) != expected) { problem = "stop record changed"; return false; }
                        byte delete = 1; // FILE_DISPOSITION_INFO is one BOOLEAN.
                        if (!SetFileInformationByHandle(handle, 4, ref delete, 1)) { problem = "stop release failed"; return false; }
                    }
                }
                if (File.Exists(path)) { problem = "a newer stop stands"; return false; }
                return true;
            }
            catch (Exception ex) { problem = ex.Message; return false; }
        }
    }

    // Text-first kickoff: activation binds an intended window before desktop pixels are read.
    // This decision class has no Win32 calls; the native dispatcher supplies fresh observations.
    public sealed class KickoffFocus
    {
        readonly object sync = new object();
        long hwnd;
        uint pid;
        public long Target { get { lock (sync) { return hwnd; } } }
        public void Reset() { lock (sync) { hwnd = 0; pid = 0; } }
        public bool Confirms(long target, uint process)
        {
            lock (sync) { return target != 0 && process != 0 && hwnd == target && pid == process; }
        }
        public void Confirm(long target, uint process)
        {
            lock (sync) { hwnd = target; pid = process; }
        }
        public string CaptureProblem(bool active, bool paused, bool exited,
                                     bool targetExists, long foreground, uint process, bool host)
        {
            // Inspecting a paused/exited machine remains read-only and never re-focuses it.
            if (!active || paused || exited) return null;
            lock (sync)
            {
                if (hwnd == 0 || pid == 0)
                {
                    const string missing = "this worker has no confirmed target for the current cycle";
                    if (host || foreground == 0 || process == 0) return missing;
                    return missing + ". Observed foreground hwnd=" + foreground + ", pid=" + process;
                }
                if (!targetExists) return "the activated target window no longer exists";
                if (host) return "the agent host is in front of the target window";
                if (hwnd != foreground || pid != process) return "the foreground no longer matches the activated target";
                return null;
            }
        }
        public static string InputProblem(long expected, bool exists, long foreground)
        {
            if (expected == 0) return null; // legacy unbound callers have no expected identity
            if (!exists) return "the expected window no longer exists; enumerate windows and activate the new target";
            if (foreground != expected) return "activation did not bring the expected window to the foreground";
            return null;
        }
    }

    // ---------- interop ----------
    // Win32 INPUT is a tagged union: [DWORD type][union { MOUSEINPUT | KEYBDINPUT | HARDWAREINPUT }].
    //
    // CRITICAL (found 2026-09-12, the hard way): the three union members MUST be
    // overlapped — LayoutKind.Explicit, all at FieldOffset(0). When they are declared
    // sequentially (the original form) Marshal.SizeOf(INPUT) is 80 instead of 40, and
    // SendInput validates cbSize against the OS's sizeof(INPUT) (40 on x64, 28 on x86):
    // every call returns 0 with ERROR_INVALID_PARAMETER (87) and injects NOTHING —
    // mouse and keyboard alike. Because the old code never checked the return value,
    // the worker kept replying ok:true while the cursor never moved, which is invisible
    // to anyone (or any model) that cannot see the screen. SendInputChecked() below now
    // turns any such failure into a loud error.
    [StructLayout(LayoutKind.Sequential)]
    struct INPUT { public uint type; public INPUTUNION u; }
    [StructLayout(LayoutKind.Explicit)]
    struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    struct HARDWAREINPUT { public uint uMsg, wParamL, wParamH; }
    [StructLayout(LayoutKind.Sequential)]
    struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)]
    struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)]
    struct CURSORINFO { public uint cbSize, flags; public IntPtr hCursor; public POINT ptScreenPos; }

    static class Native
    {
        public const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
        public const uint MOUSEEVENTF_LEFTDOWN = 0x0002, MOUSEEVENTF_LEFTUP = 0x0004,
            MOUSEEVENTF_RIGHTDOWN = 0x0008, MOUSEEVENTF_RIGHTUP = 0x0010,
            MOUSEEVENTF_MIDDLEDOWN = 0x0020, MOUSEEVENTF_MIDDLEUP = 0x0040,
            MOUSEEVENTF_WHEEL = 0x0800, MOUSEEVENTF_HWHEEL = 0x1000,
            MOUSEEVENTF_MOVE = 0x0001, MOUSEEVENTF_ABSOLUTE = 0x8000, MOUSEEVENTF_VIRTUALDESK = 0x4000;
        public const uint KEYEVENTF_KEYUP = 0x0002, KEYEVENTF_UNICODE = 0x0004;
        // Right-hand Ctrl/Alt/Win produce an E0-prefixed scan code ("extended" keys) — Microsoft's
        // KEYBDINPUT.dwFlags documents KEYEVENTF_EXTENDEDKEY as that prefix. Right SHIFT is NOT an
        // extended key (its own scan code 0x36, no E0), so it must NOT carry this flag.
        public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        public const uint WHEEL_DELTA = 120;
        public const int SM_XVIRTUALSCREEN = 76, SM_YVIRTUALSCREEN = 77,
            SM_CXVIRTUALSCREEN = 78, SM_CYVIRTUALSCREEN = 79, SM_CMONITORS = 80;
        public const uint WM_CLOSE = 0x0010;
        public const int SW_MINIMIZE = 6, SW_MAXIMIZE = 3, SW_RESTORE = 9, SW_SHOWNOACTIVATE = 4, SW_SHOW = 5;
        public const uint CURSOR_SHOWING = 0x00000001, DI_NORMAL = 0x0003;

        [DllImport("user32.dll", SetLastError = true)]
        public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
        [DllImport("user32.dll")]
        public static extern bool GetCursorPos(out POINT p);
        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")]
        public static extern bool SetProcessDpiAwarenessContext(IntPtr value); // -4 = PerMonitorV2
        [DllImport("user32.dll")]
        public static extern int GetSystemMetrics(int nIndex);
        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);

        // "Has the human touched ANYTHING?" — the system-wide last-input tick.
        // This is how the ask op knows whether the human answered inside the window: it is a fact
        // about the machine, not a guess about intent. Synthetic input bumps it too, which is why
        // the ask op must send NOTHING while it waits.
        [StructLayout(LayoutKind.Sequential)]
        public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
        [DllImport("user32.dll")]
        public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);

        // ---- the wheel hook: "a hand on the mouse" that the cursor monitor cannot see -----------
        // GetCursorPos does not move when the wheel turns, so a human scrolling the page out from
        // under the agent was invisible to the monitor. A low-level mouse hook sees WM_MOUSEWHEEL
        // with the same dwExtraInfo magic the keyboard hook uses, so OUR OWN scrolling (SendMouse
        // stamps OwnMagic) is excluded by construction rather than by guessing.
        public const int WH_MOUSE_LL = 14;
        public const int WM_MOUSEWHEEL_ = 0x020A;
        [StructLayout(LayoutKind.Sequential)]
        public struct MSLLHOOKSTRUCT
        {
            public POINT pt;
            public uint mouseData;
            public uint flags;
            public uint time;
            public IntPtr dwExtraInfo;
        }
        public delegate IntPtr LowLevelMouseProc(int nCode, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr SetWindowsHookEx(int idHook, LowLevelMouseProc lpfn, IntPtr hMod, uint dwThreadId);
        public static uint LastInputTick()
        {
            try
            {
                LASTINPUTINFO li = new LASTINPUTINFO();
                li.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
                if (GetLastInputInfo(ref li)) return li.dwTime;
            }
            catch { }
            return 0;
        }
        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);
        [DllImport("user32.dll")]
        public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")]
        public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
        [DllImport("user32.dll")]
        public static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
        [DllImport("user32.dll")]
        public static extern bool AttachThreadInput(uint a, uint b, bool attach);
        [DllImport("kernel32.dll")]
        public static extern uint GetCurrentThreadId();
        // ---- focus / integrity probing (2026-09-13 "typing never lands" investigation) ----
        [DllImport("user32.dll")]
        public static extern IntPtr GetParent(IntPtr hWnd);
        // GW_OWNER=4: a modal dialog's owner is the window that opened it (SameInputFamily).
        [DllImport("user32.dll")]
        public static extern IntPtr GetWindow(IntPtr hWnd, uint cmd);
        [DllImport("user32.dll")]
        public static extern IntPtr GetLastActivePopup(IntPtr hWnd);
        // ---- caret evidence: where WOULD the next character go? ----
        // GUITHREADINFO reports the caret for the FOREGROUND THREAD without AttachThreadInput, and
        // works in apps where UIA has no TextPattern (Word's document, many Win32 editors).
        [StructLayout(LayoutKind.Sequential)]
        public struct GUITHREADINFO
        {
            public int cbSize;
            public int flags;
            public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret;
            public RECT rcCaret;
        }
        [DllImport("user32.dll")] public static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO info);
        [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
        [DllImport("user32.dll")]
        public static extern IntPtr WindowFromPoint(POINT p);
        [DllImport("user32.dll")]
        public static extern bool GetClientRect(IntPtr h, out RECT r);
        [DllImport("user32.dll")]
        public static extern bool ClientToScreen(IntPtr h, ref POINT p);
        // ground-truth probes (see ProbePoint/ProbeFocus)
        [DllImport("user32.dll")]
        public static extern int GetWindowLong(IntPtr h, int index);
        [DllImport("user32.dll")]
        public static extern bool IsWindowEnabled(IntPtr h);
        [DllImport("user32.dll")]
        public static extern bool IsHungAppWindow(IntPtr h);
        [DllImport("user32.dll")]
        public static extern uint GetDpiForWindow(IntPtr h);
        // UIPI drops synthetic input aimed at a higher-integrity window WITHOUT any error —
        // the one failure mode a "did my click work?" probe cannot see from the outside.
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr h);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint WaitForSingleObject(IntPtr h, uint ms);
        // ---- process ancestry: is a covered window the target app's OWN embedded renderer? ----
        // A WeChat article panel (WeChatAppEx) or an Electron utility process is a legitimate
        // descendant of the app the caller aimed at; an unrelated window on top is not.
        public const uint TH32CS_SNAPPROCESS = 0x00000002;
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct PROCESSENTRY32W
        {
            public uint dwSize, cntUsage, th32ProcessID;
            public IntPtr th32DefaultHeapID;
            public uint th32ModuleID, cntThreads, th32ParentProcessID, pcPriClassBase, dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
        }
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool Process32FirstW(IntPtr snapshot, ref PROCESSENTRY32W entry);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool Process32NextW(IntPtr snapshot, ref PROCESSENTRY32W entry);
        // ---- host guard: which executable is the process that owns this window? ----
        // OpenProcess + QueryFullProcessImageName is the ONLY safe way to ask: Process.MainModule
        // throws for any process this worker may not read (see IsHostPid).
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool QueryFullProcessImageName(IntPtr h, int flags, StringBuilder buf, ref int size);
        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool OpenProcessToken(IntPtr proc, uint access, out IntPtr token);
        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool GetTokenInformation(IntPtr token, int cls, out uint info, uint len, out uint ret);
        [DllImport("advapi32.dll", EntryPoint = "GetTokenInformation", SetLastError = true)]
        public static extern bool GetTokenInformationBuffer(IntPtr token, int cls, IntPtr info, uint len, out uint ret);
        [DllImport("advapi32.dll")] public static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
        [DllImport("advapi32.dll")] public static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);
        public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000, TOKEN_QUERY = 0x0008;
        public const int TokenElevation = 20;
        [DllImport("user32.dll")]
        public static extern IntPtr GetDC(IntPtr hWnd);
        [DllImport("user32.dll")]
        public static extern int ReleaseDC(IntPtr hWnd, IntPtr dc);
        [DllImport("gdi32.dll")]
        public static extern bool BitBlt(IntPtr dst, int x, int y, int w, int h, IntPtr src, int x1, int y1, uint rop);
        [DllImport("gdi32.dll")]
        public static extern IntPtr CreateCompatibleDC(IntPtr dc);
        [DllImport("gdi32.dll")]
        public static extern bool DeleteDC(IntPtr dc);
        [DllImport("gdi32.dll")]
        public static extern IntPtr CreateCompatibleBitmap(IntPtr dc, int w, int h);
        [DllImport("gdi32.dll")]
        public static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);
        [DllImport("gdi32.dll")]
        public static extern bool DeleteObject(IntPtr obj);
        [StructLayout(LayoutKind.Sequential)]
        public struct BITMAPINFOHEADER { public uint biSize; public int biWidth, biHeight; public ushort biPlanes, biBitCount; public uint biCompression, biSizeImage; public int biXPelsPerMeter, biYPelsPerMeter; public uint biClrUsed, biClrImportant; }
        [StructLayout(LayoutKind.Sequential)]
        public struct BITMAPINFO { public BITMAPINFOHEADER bmiHeader; public uint biColors; }
        [DllImport("gdi32.dll")]
        public static extern IntPtr CreateDIBSection(IntPtr dc, ref BITMAPINFO bmi, uint usage, out IntPtr bits, IntPtr hSection, uint offset);
        [DllImport("user32.dll")]
        public static extern bool GetCursorInfo(ref CURSORINFO pci);
        [DllImport("user32.dll", EntryPoint = "LoadCursorW")]
        public static extern IntPtr LoadCursor(IntPtr instance, IntPtr resource);
        [DllImport("user32.dll")]
        public static extern bool DrawIconEx(IntPtr hdc, int xLeft, int yTop, IntPtr hIcon, int cxWidth, int cyHeight, int istepIfAniCur, IntPtr hbrFlickerFreeDraw, uint diFlags);
        [DllImport("user32.dll")]
        public static extern uint SendNotifyMessage(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);
        // Secure-desktop probe: while the UAC prompt (or the lock screen) is up, an unprivileged
        // thread CANNOT open the input desktop — that refusal is the only reliable, permission-free
        // witness that the machine switched to the surface automation must never touch.
        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
        [DllImport("user32.dll")]
        public static extern bool CloseDesktop(IntPtr h);
        [DllImport("user32.dll")]
        public static extern IntPtr GetThreadDesktop(uint threadId);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool GetUserObjectInformation(IntPtr obj, int index, StringBuilder info, int length, out int needed);

        // ---- low-level keyboard hook: the human's emergency brake ----
        public delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);
        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool UnhookWindowsHookEx(IntPtr hhk);
        [DllImport("user32.dll")]
        public static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")]
        public static extern short GetAsyncKeyState(int vKey);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetMessage(out NativeMsg msg, IntPtr hWnd, uint min, uint max);
        [DllImport("user32.dll")]
        public static extern bool TranslateMessage(ref NativeMsg msg);
        [DllImport("user32.dll")]
        public static extern IntPtr DispatchMessage(ref NativeMsg msg);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern IntPtr FindWindow(string cls, string win);
        [DllImport("user32.dll")]
        public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        public static extern IntPtr GetModuleHandle(string lpModuleName);
        [StructLayout(LayoutKind.Sequential)]
        public struct KBDLLHOOKSTRUCT { public uint vkCode, scanCode, flags, time; public IntPtr dwExtraInfo; }
        [StructLayout(LayoutKind.Sequential)]
        public struct NativeMsg { public IntPtr hwnd; public uint message; public IntPtr wParam, lParam; public uint time; public int ptX, ptY; public uint lPrivate; }
        public const int WH_KEYBOARD_LL = 13, WM_KEYDOWN_ = 0x0100, WM_SYSKEYDOWN_ = 0x0104,
                         WM_KEYUP_ = 0x0101, WM_SYSKEYUP_ = 0x0105;
        // KBDLLHOOKSTRUCT.flags bit 4: the key did NOT come from the physical keyboard — some
        // program called SendInput/keybd_event (a remote-control session, a macro tool, ourselves).
        // Microsoft documents this as LLKHF_INJECTED; it is the only field that separates "a hand on
        // this keyboard" from "another program typing on its behalf" (D, 2026-09-13).
        public const uint LLKHF_INJECTED = 0x10;
        public const int VK_ESCAPE = 0x1B, VK_CONTROL = 0x11, VK_MENU = 0x12, VK_Q = 0x51, VK_SHIFT = 0x10, VK_R = 0x52;
        // Mice and the left Windows key, needed by ReleaseStuck(): a release may only be sent for a
        // button/key the OS reports as DOWN (bug, 2026-09-13).
        public const int VK_LBUTTON = 0x01, VK_RBUTTON = 0x02, VK_MBUTTON = 0x04, VK_LWIN = 0x5B;
    }

    // ---------- agent activity indicator (GPT-desktop-style cue) ----------
    // While the agent is driving the mouse/keyboard, a soft blue glow hugs the border of
    // the screen, so the human always knows who owns the pointer — the visual answer to
    // "is the machine doing something right now?".
    //
    // Deliberate properties:
    //   * click-through (WS_EX_TRANSPARENT) and never-activating (WS_EX_NOACTIVATE):
    //     the overlay can never steal focus from the app being driven.
    //   * uses the built-in "STATIC" window class, so there is no RegisterClass / WndProc
    //     to get wrong.
    //   * the glow bitmap is rendered ONCE; showing/hiding only changes the layered
    //     window's constant alpha (~0 cost per frame), which keeps it smooth during drags.
    static class Glow
    {
        const int WS_POPUP = unchecked((int)0x80000000);
        const int WS_EX_LAYERED = 0x00080000, WS_EX_TRANSPARENT = 0x00000020,
                  WS_EX_TOOLWINDOW = 0x00000080, WS_EX_NOACTIVATE = 0x08000000,
                  WS_EX_TOPMOST = 0x00000008;
        const int ULW_ALPHA = 2, AC_SRC_OVER = 0, AC_SRC_ALPHA = 1;
        const int SW_SHOWNOACTIVATE = 4, SW_HIDE = 0;
        const uint PM_REMOVE = 1;

        [StructLayout(LayoutKind.Sequential)] struct POINTL { public int x, y; }
        [StructLayout(LayoutKind.Sequential)] struct SIZEL { public int cx, cy; }
        [StructLayout(LayoutKind.Sequential, Pack = 1)]
        struct BLENDFUNCTION { public byte BlendOp, BlendFlags, SourceConstantAlpha, AlphaFormat; }

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern IntPtr CreateWindowEx(int exStyle, string cls, string name, int style,
            int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
        [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr h);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
        [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
        [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr h);
        [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr h, IntPtr dc);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool PeekMessage(out Native.NativeMsg m, IntPtr h, uint min, uint max, uint remove);
        [DllImport("user32.dll")] static extern bool ValidateRect(IntPtr h, IntPtr rect);
        [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
        [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
        [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr o);
        [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr o);
        [DllImport("gdi32.dll")] static extern IntPtr CreateDIBSection(IntPtr dc, ref Native.BITMAPINFO bmi, uint usage, out IntPtr bits, IntPtr section, uint offset);
        [DllImport("user32.dll", SetLastError = true)] static extern bool UpdateLayeredWindow(IntPtr h, IntPtr dst, ref POINTL pptDst, ref SIZEL psize,
            IntPtr src, ref POINTL pptSrc, int colorKey, ref BLENDFUNCTION blend, int flags);
        [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);
        [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr hwnd, uint affinity);

        static Thread _thread;
        static volatile bool _preparing;
        static long _preparationStart;
        // The renderer wakes only the preparation loop. Serial and frame checks
        // remain authoritative even after a stale signal or a timed-out wait.
        static readonly AutoResetEvent PreparationFrame = new AutoResetEvent(false);
        public static void WaitForPreparationFrame(int ms) { PreparationFrame.WaitOne(ms); }
        static int VisibleElapsed()
        {
            long elapsed = PreparationClock.ElapsedMilliseconds - Interlocked.Read(ref _preparationStart);
            return (int)Math.Max(0L, Math.Min((long)Int32.MaxValue, elapsed));
        }
        static int _preparationSerial, _presentedPreparation, _completedPreparation;
        static volatile string _rendererStage = "not-started", _rendererFault;
        static volatile int _lastLoopTick, _lastPresentTick, _lastFailedError;
        static int _frames, _presentAttempts, _presentSuccesses, _lastAttemptWant, _lastAttemptSerial;
        static int _lastAttemptedPreparationSerial = -1, _lastFailedSerial = -1, _lastFailedWant, _rebuiltSerial = -1;
        public static Dictionary<string, object> Health()
        {
            var thread = _thread;
            int now = Environment.TickCount;
            return Program.Dict("workerPid", System.Diagnostics.Process.GetCurrentProcess().Id,
                "threadAlive", thread != null && thread.IsAlive, "stage", _rendererStage, "fault", _rendererFault,
                "want", Want, "preparationSerial", Volatile.Read(ref _preparationSerial), "presentedSerial", Volatile.Read(ref _presentedPreparation),
                "completedSerial", Volatile.Read(ref _completedPreparation),
                "loopAgeMs", Volatile.Read(ref _frames) == 0 ? (object)null : unchecked((uint)(now - _lastLoopTick)),
                "presentAttempts", Volatile.Read(ref _presentAttempts), "lastAttemptWant", Volatile.Read(ref _lastAttemptWant),
                "lastAttemptSerial", Volatile.Read(ref _lastAttemptSerial), "presentSuccesses", Volatile.Read(ref _presentSuccesses),
                "lastAttemptedPreparationSerial", Volatile.Read(ref _lastAttemptedPreparationSerial),
                "lastSuccessAgeMs", Volatile.Read(ref _presentSuccesses) == 0 ? (object)null : unchecked((uint)(now - _lastPresentTick)),
                "lastFailedSerial", Volatile.Read(ref _lastFailedSerial), "lastFailedWant", Volatile.Read(ref _lastFailedWant),
                "lastWin32Error", Volatile.Read(ref _lastFailedSerial) < 0 ? (object)null : _lastFailedError,
                "rebuiltSerial", Volatile.Read(ref _rebuiltSerial), "pointerFault", AgentPointer.Fault);
        }
        static readonly Stopwatch PreparationClock = Stopwatch.StartNew();
        static readonly PreparationCadence PreparationFrequency = new PreparationCadence();
        static readonly PreparationCadence SelectionFrequency = new PreparationCadence();
        const int SelectionNoticeMs = 300;
        static int _selectionSerial;
        static volatile int _preparationMs = PreparationCadence.FullMs;
        public static int PreparationMs { get { return _preparationMs; } }
        static volatile bool _enabled = true;
        static volatile string _label = "AI 正在操控此电脑 · 监听中";

        /// Legacy indicator requests announce monitoring; only real input can paint deep blue.
        public static void Touch(int holdMs)
        {
            if (!_enabled) return;
            _sceneVisible = true;
            _thinking = true;
            EnsureStarted();
        }
        // Renderer visibility is deliberately separate from scene ownership.
        // Hiding the indicator must neither release the scene nor resurrect it
        // on the next frame solely because the authoritative hold is still true.
        static volatile bool _sceneVisible = true;
        public static void Off() { _sceneVisible = false; _preparing = false; _thinking = false; }
        public static bool Acting { get { return SceneControl.Acting; } }
        public static bool Holding { get { return SceneControl.Holding; } }
        public static bool Preparing { get { return _preparing; } }
        public static bool PreparationVisible { get { return _preparing && Volatile.Read(ref _presentedPreparation) == Volatile.Read(ref _preparationSerial); } }
        public static bool PreparationComplete { get { return _preparing && Volatile.Read(ref _completedPreparation) == Volatile.Read(ref _preparationSerial); } }
        public static void ActuationBegin() { _sceneVisible = true; EnsureStarted(); }
        public static void ActuationEnd() { }
        public static void Prepare(bool on)
        {
            if (!on) { _preparing = false; return; }
            StartPreparation(false);
        }
        public static void PrepareSelection() { StartPreparation(true); }
        public static void PrepareRunningSelection() { StartPreparation(true, true); }
        static void StartPreparation(bool selection, bool running = false)
        {
            Interlocked.Exchange(ref _preparationStart, 0);
            long now = PreparationClock.ElapsedMilliseconds;
            int normal = PreparationFrequency.Duration(now);
            _preparationMs = !selection ? normal : running ? PreparationCadence.RepeatMs :
                Math.Min(normal, Math.Min(SelectionNoticeMs, SelectionFrequency.Duration(now)));
            int serial = Interlocked.Increment(ref _preparationSerial);
            Volatile.Write(ref _selectionSerial, selection ? serial : unchecked(serial - 1));
            _preparing = true; _enabled = true; _sceneVisible = true; EnsureStarted();
        }

        public static void PreparationPresented(int serial)
        {
            if (!_preparing || serial != Volatile.Read(ref _preparationSerial)) return;
            Interlocked.Exchange(ref _preparationStart, PreparationClock.ElapsedMilliseconds);
            var cadence = serial == Volatile.Read(ref _selectionSerial) ? SelectionFrequency : PreparationFrequency;
            cadence.Presented(PreparationClock.ElapsedMilliseconds);
            Volatile.Write(ref _presentedPreparation, serial);
            PreparationFrame.Set();
        }

        // Nested injection sequences stay observable across drag/key/typing gaps.
        // The enclosing actual action scope controls ownership and the deep-blue cue.
        static int _injecting = 0;               // refcount; Interlocked supplies the barriers
        public static void InputBegin() { Interlocked.Increment(ref _injecting); }
        public static void InputEnd() { if (Interlocked.Decrement(ref _injecting) < 0) _injecting = 0; }
        public static bool Injecting { get { return _injecting > 0; } }
        public static void KeepActing() { /* Solid blue follows actual input; the separate scene hold survives it. */ }

        // Emergency stop must LOOK like one. The normal fade is a slow ease (~1.6 s) which,
        // during a panic, reads as "nothing happened" — so this snaps the overlay to zero on
        // the very next tick instead of easing down.
        static volatile bool _killNow = false;
        public static void Kill()
        {
            _sceneVisible = false; _preparing = false; _thinking = false; _flashStart = 0;
            _killNow = true;
            // The hands-off state is over (release/calm/brake): the countdown continuity window
            // must not survive into the next sequence.
            Program.ResetReannounceGrace();
        }

        // Cyan thinking/monitoring is a lifecycle latch, with no elapsed-time expiry. Off/Kill
        // clear it on explicit lifecycle transitions; approval waits and thinking may take as
        // long as needed. A bool also avoids TickCount wraparound changing a long-lived cycle.
        static volatile bool _thinking = false;
        public static void HumanYield() { EnsureStarted(); }
        public static bool ThinkingActive { get { return _enabled && _thinking; } }

        /// Mark "the agent is engaged" until an explicit Off/Kill. The holdMs argument remains
        /// for caller compatibility but cannot impose an expiry on the computer-use cycle.
        public static void Thinking(int holdMs)
        {
            if (!_enabled) return;
            _sceneVisible = true;
            _thinking = true;
            EnsureStarted();
        }

        // yellow "a screenshot was just taken" flash, drawn around the captured region
        static volatile int _flashStart = 0, _flashMs = 620;
        static volatile int _fx, _fy, _fw, _fh;
        static volatile bool _stoppedMode = false;
        static volatile bool _askMode = false;
        /// **The agent is asking a question** — the ONE red border the human did not raise.
        ///
        /// It must be unmistakable in two ways at once (human spec 2026-09-12): RED like a stop,
        /// but BREATHING AT TWICE THE CYAN RATE (1250 ms vs 2500 ms).
        ///
        /// THERE IS NO CLOCK (merge-design.md §5.1 item 10). This comment used to say the state was
        /// TIME-BOXED and that the human's look "hands over to the ordinary steady red: the clock is
        /// gone" — there is no clock to be gone at either end now: `beginAsk` engages this state and
        /// returns, and `endAsk` leaves it either way, and the answer comes from the client-UI card
        /// with no countdown. What the card's ①/② choice decides is whether the brake STAYS (Ask off,
        /// Stopped on: the ordinary steady pause, the human's own) or goes (both off).
        public static void Ask(bool on) { _askMode = on; }

        /// The ONE derivation of "which light is on screen", as a pure function of the panic flags.
        ///
        /// F2 (2026-09-13): this used to be computed inline in the render loop from `_askMode`,
        /// `_stoppedMode` and the flash, with `Panic.Exited` handled only by imperatively calling
        /// Glow.Kill()/Stopped(false) from Exit(). That is a check-then-paint race: the ask state's
        /// own ending (now `EndAsk`, running on the op thread when `endAsk` arrives) could
        /// set `_stoppedMode` again a microsecond AFTER the teardown had cleared it, and the very
        /// next frame painted the steady red of a pause on a session that had just been ended.
        /// With the derivation here, "an exit outranks every other flag" is structural: there is no
        /// window between the check and the paint, because there is no check to race — the frame
        /// simply derives 0 for as long as the record stands.
        public static int DeriveWant(bool flashOn, int committed)
        {
            if (Panic.Exited) return 0;
            bool sceneVisible = _enabled && _sceneVisible;
            return _askMode ? 5 : (_stoppedMode ? 4 : (Panic.HumanActive ? 6 : (_preparing ? 7 : (Acting && sceneVisible ? 1 : (Holding && sceneVisible ? 8 : (flashOn ? 2 : committed))))));
        }
        /// The title states the same fact as the light, derived the same way (an ended session must
        /// not advertise "已暂停 · Ctrl+Alt+R 继续" in the window list).
        public static string DeriveTitle(string label)
        {
            if (Panic.Exited) return "AI 已停止操控 · 未监听";
            return _askMode ? "AI 正在提问 · 在 DSH 聊天里回答 · 无倒计时（Ctrl+Alt+R 撤销）"
                : (_stoppedMode ? "已暂停 · Ctrl+Alt+R 继续 · Ctrl+Alt+Q 退出" : Panic.HumanActive ? "已让出键鼠 · 等待人操作 · 静默 3 秒后继续" : _preparing ? "即将开始操作，请暂停键鼠 · " + (PreparationMs / 1000.0).ToString("0.0") + " 秒准备" : Acting ? "AI 正在操作 · 请暂勿移动键鼠" : Holding ? "AI 正在检查 · 请保持页面与鼠标位置" : ThinkingActive ? "可自由使用键鼠 · AI 未占用现场" : label);
        }
        static volatile string _shownTitle = null;
        // What the indicator is ACTUALLY rendering right now, readable from outside via `probe`.
        // The light is a fact about the machine, so it gets the same treatment as every other fact
        // in this file: it must be observable without a screenshot and without trusting prose.
        static volatile int _want = 0;
        public static int Want { get { return _want; } }
        public static string ShownTitle { get { return _shownTitle; } }
        static IntPtr _hwnd = IntPtr.Zero;
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern bool SetWindowText(IntPtr h, string text);
        public static void Stopped(bool on)
        {
            // Only the window owner sets the title (in Run). A physical brake must
            // never wait for WM_SETTEXT to be serviced by the overlay thread.
            _stoppedMode = on;
        }

        /// Mark "the agent just captured the screen": a yellow border flashes around the
        /// captured rectangle (the whole screen for a full-screen grab), so the human can
        /// see exactly which step took the picture.
        public static void Flash(int x, int y, int w, int h, int ms)
        {
            // A capture must read as an EVENT, and since 2026-09-12 it reads as a THREE-BEAT cue
            // (user-requested): two quick pulses to "charge up", then a burst at full brightness,
            // then a short fade. The shape lives in FlashAlpha(); this only sets the window.
            // (2026-09-13 history: the frame used to look "always on" because a 900 ms throttle
            // dropped most flashes and the alpha eased slowly; then it went INVISIBLE entirely
            // because the present was gated on an alpha change it had already snapped past.)
            _fx = x; _fy = y; _fw = w; _fh = h;
            _flashMs = Math.Max(200, Math.Min(900, ms));
            _flashStart = Environment.TickCount;
            if (_flashStart == 0) _flashStart = 1;
            EnsureStarted();
        }

        // Layer alpha that means "full" for every state (80% of 255, per the human's request).
        public const int FullAlpha = 204;

        /// The capture cue's brightness envelope, in ms since the flash started:
        ///   0- 70  pulse 1, about half brightness      (charge)
        ///  70-130  off
        /// 130-200  pulse 2, about three quarters       (charge)
        /// 200-250  off
        /// 250-300  BURST at full brightness            ("啪" )
        /// 300-560  short fade out
        /// Returns the LAYER alpha only: the bitmap keeps its own soft gradient, so the cue stays
        /// a glow rather than a hard stripe.
        static int FlashAlpha(int e)
        {
            if (e < 0) return 0;
            if (e < 70) return (int)(FullAlpha * 0.45);
            if (e < 130) return (int)(FullAlpha * 0.10);
            if (e < 200) return (int)(FullAlpha * 0.75);
            if (e < 250) return (int)(FullAlpha * 0.15);
            if (e < 300) return FullAlpha;
            double t = (e - 300) / 260.0;
            if (t >= 1.0) return 0;
            return (int)Math.Round(FullAlpha * Math.Pow(1 - t, 1.7));
        }

        public static bool Enabled { get { return _enabled; } set { _enabled = value; } }

        /// Force the overlay into existence. Used when a stop is ADOPTED from another process:
        /// the red border must be visible even though this process never actuated anything.
        public static void Reveal() { _enabled = true; _sceneVisible = true; EnsureStarted(); }

        static void EnsureStarted()
        {
            if (_thread != null) return;
            lock (typeof(Glow))
            {
                if (_thread != null) return;
                _thread = new Thread(ThreadProc);
                _thread.IsBackground = true;
                _thread.Name = "dsh-glow";
                _thread.Start();
            }
        }

        static void ThreadProc()
        {
            try { Run(); }
            catch (Exception ex)
            {
                _rendererFault = _rendererStage + ": " + ex.Message;
                Program.AuditRecord("GLOW-RENDER-ERROR", _rendererFault);
            }
            finally
            {
                _rendererStage = "stopped";
                lock (typeof(Glow)) { _thread = null; }
            }
        }

        static void PumpOverlayMessages(IntPtr hwnd)
        {
            _rendererStage = "message-pump";
            const uint WM_PAINT = 0x000F;
            Native.NativeMsg msg;
            for (int i = 0; i < 32 && PeekMessage(out msg, hwnd, 0, 0, PM_REMOVE); i++)
            {
                // UpdateLayeredWindow provides all pixels. WM_PAINT stays pending
                // until its update region is validated, even with PM_REMOVE.
                if (msg.message == WM_PAINT) ValidateRect(msg.hwnd, IntPtr.Zero);
                else Native.DispatchMessage(ref msg);
            }
        }

        static void Run()
        {
            while (RenderOverlay()) { } // Rebuild at most once per unpresented preparation.
        }

        static bool RenderOverlay()
        {
            _rendererFault = null;
            _rendererStage = "display-metrics";
            int vx = GetSystemMetrics(Native.SM_XVIRTUALSCREEN);
            int vy = GetSystemMetrics(Native.SM_YVIRTUALSCREEN);
            int vw = GetSystemMetrics(Native.SM_CXVIRTUALSCREEN);
            int vh = GetSystemMetrics(Native.SM_CYVIRTUALSCREEN);
            if (vw <= 0 || vh <= 0) throw new InvalidOperationException("empty virtual desktop");

            _rendererStage = "create-window";
            IntPtr hwnd = CreateWindowEx(
                WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TOPMOST,
                "STATIC", _label, WS_POPUP, vx, vy, vw, vh, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
            if (hwnd == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            IntPtr screenDc = IntPtr.Zero, memDc = IntPtr.Zero, dib = IntPtr.Zero, oldBmp = IntPtr.Zero;
            try
            {
                TryExcludeOverlayFromCapture(hwnd);
                _hwnd = hwnd;
                _rendererStage = "create-surface";
                screenDc = GetDC(IntPtr.Zero);
                if (screenDc == IntPtr.Zero) throw new InvalidOperationException("GetDC failed");
                memDc = CreateCompatibleDC(screenDc);
                if (memDc == IntPtr.Zero) throw new InvalidOperationException("CreateCompatibleDC failed");
                Native.BITMAPINFO bmi = new Native.BITMAPINFO();
                bmi.bmiHeader.biSize = (uint)Marshal.SizeOf(typeof(Native.BITMAPINFOHEADER));
                bmi.bmiHeader.biWidth = vw;
                bmi.bmiHeader.biHeight = -vh;          // top-down
                bmi.bmiHeader.biPlanes = 1;
                bmi.bmiHeader.biBitCount = 32;
                IntPtr bits;
                dib = CreateDIBSection(screenDc, ref bmi, 0, out bits, IntPtr.Zero, 0);
                if (dib == IntPtr.Zero) throw new InvalidOperationException("CreateDIBSection failed");
                oldBmp = SelectObject(memDc, dib);
                if (oldBmp == IntPtr.Zero || oldBmp == new IntPtr(-1)) throw new InvalidOperationException("SelectObject failed");
                _rendererStage = "rendering";
                return RenderFrames(hwnd, screenDc, memDc, bits, vx, vy, vw, vh);
            }
            finally
            {
                AgentPointer.Dispose();
                _hwnd = IntPtr.Zero; _shownTitle = null;
                if (oldBmp != IntPtr.Zero && oldBmp != new IntPtr(-1)) SelectObject(memDc, oldBmp);
                if (dib != IntPtr.Zero) DeleteObject(dib);
                if (memDc != IntPtr.Zero) DeleteDC(memDc);
                if (screenDc != IntPtr.Zero) ReleaseDC(IntPtr.Zero, screenDc);
                DestroyWindow(hwnd);
            }
        }

        static bool RenderFrames(IntPtr hwnd, IntPtr screenDc, IntPtr memDc, IntPtr bits, int vx, int vy, int vw, int vh)
        {
            POINTL dst = new POINTL(); dst.x = vx; dst.y = vy;
            POINTL src = new POINTL(); src.x = 0; src.y = 0;
            SIZEL size = new SIZEL(); size.cx = vw; size.cy = vh;

            // ---- state machine with dwell hysteresis (no strobing) ----
            int curBitmap = 0;      // 0 = none, 1 = blue border, 2 = yellow flash
            int paintedFlash = 0;
            int lastPreparationPaint = 0;
            bool enhancedIdle = Environment.GetEnvironmentVariable("DSH_CU_BOUND_WINDOW") == "1";
            bool idlePresented = false, retryIdle = false;
            int lastIdlePresent = 0;
            int alpha = 0;
            bool visible = false;
            int committed = 0;
            while (true)
            {
                _lastLoopTick = Environment.TickCount;
                _rendererStage = "rendering";
                Interlocked.Increment(ref _frames);
                // Solid blue is actual input; breathing blue retains the scene between
                // steps. Cyan is reserved for an explicitly free desktop.
                bool acting = _enabled && _sceneVisible && Acting;
                bool thinking = ThinkingActive;
                bool flashOn = _flashStart != 0 && unchecked(Environment.TickCount - _flashStart) < _flashMs;

                committed = acting ? 1 : (thinking ? 3 : 0);

                // ONE derivation (Glow.DeriveWant): the exit flag outranks ask/stop/flash/committed,
                // so no later state change on another thread can paint a light on an ended session.
                int preparationSerial = Volatile.Read(ref _preparationSerial);
                int want = DeriveWant(flashOn, committed);
                _want = want;            // publish it: the state the light is showing, as a fact
                AgentPointer.Update(want == 1 || want == 8, want == 8);

                // Keep the overlay's WINDOW TITLE in sync with the state, from the render loop.
                // When the title was only written by Stopped(), a process that INHERITED a stop
                // before this thread created the window (SyncFromFile at startup)
                // showed a red border with the title "AI 正在操控此电脑". The title is the text
                // channel the agent and the human both read, so a lying title is worse than none.
                // It is derived from the same flags (Glow.DeriveTitle) and a hidden window still has
                // a title — leaving "监听中" on a window whose cycle is over is the same class of lie.
                string wantTitle = DeriveTitle(_label);
                if (wantTitle != _shownTitle)
                {
                    _shownTitle = wantTitle;
                    try { SetWindowText(hwnd, wantTitle); } catch { }
                }

                // hard cut on emergency stop: no easing, no afterglow
                if (_killNow)
                {
                    _killNow = false;
                    AgentPointer.Hide();
                    alpha = 0;
                    if (visible) { ShowWindow(hwnd, SW_HIDE); visible = false; }
                    curBitmap = 0; committed = 0; paintedFlash = 0;
                    idlePresented = retryIdle = false;
                    PumpOverlayMessages(hwnd);
                    Thread.Sleep(12);
                    continue;
                }
                // want: 0 idle | 1 acting (deep blue) | 3 thinking (pale blue) | 2 flash (yellow)
                //       4 emergency-stopped (RED, steady — the session is dead until re-armed)
                int needBitmap = want == 7 ? 6 : want == 6 ? 5 : want == 2 ? 2 : (want == 0 ? curBitmap : ((want == 1 || want == 8) ? 3 : (want == 4 || want == 5 ? 4 : 1)));
                // A REPAINT MUST REACH THE SCREEN EVEN WHEN ALPHA DOES NOT MOVE.
                //
                // The present below used to be gated on `diff != 0` alone, while the flash snaps
                // alpha straight to its target three lines further down. So on a flash:
                //   alpha = 204, target = 204, diff = 0  ->  UpdateLayeredWindow never ran, the
                // yellow frame sat in the offscreen bitmap and was NEVER SHOWN (reported
                // 2026-09-12: "screenshots never flash yellow"). The same gate could swallow the
                // RED frame when the border happened to be at full alpha already — whether the
                // brake was visible was luck. Present when EITHER the bitmap or the alpha changed.
                bool repaint = false;
                int preparationElapsed = -1;
                // The closing frame is due at the end of the visible interval,
                // even when the last animation frame was less than 50 ms ago.
                if (want == 7 && (curBitmap != 6 || !PreparationVisible || unchecked(Environment.TickCount - lastPreparationPaint) >= 50 ||
                    (!PreparationComplete && VisibleElapsed() >= PreparationMs)))
                {
                    lastPreparationPaint = Environment.TickCount;
                    preparationElapsed = PreparationVisible ? VisibleElapsed() : 0;
                    PaintPreparation(bits, vw, vh, preparationElapsed);
                    curBitmap = 6; repaint = true;
                }
                else if (needBitmap == 2 && paintedFlash != _flashStart) { PaintFlash(bits, vw, vh); paintedFlash = _flashStart; curBitmap = 2; alpha = 204; repaint = true; /* snap ON at 80%: a flash is an event, not a fade */ }
                else if (needBitmap == 5 && curBitmap != 5) { PaintHumanYield(bits, vw, vh); curBitmap = 5; repaint = true; }
                else if (needBitmap == 4 && curBitmap != 4) { PaintStop(bits, vw, vh); curBitmap = 4; repaint = true; }
                else if (needBitmap == 3 && curBitmap != 3) { PaintBlue(bits, vw, vh, true); curBitmap = 3; repaint = true; }
                else if (needBitmap == 1 && curBitmap != 1) { PaintBlue(bits, vw, vh, false); curBitmap = 1; repaint = true; }

                // Perceived brightness = bitmap alpha x THIS constant alpha, so the "80% as dense"
                // request is implemented here and only here (the bitmaps keep their own peaks).
                const int FULL = FullAlpha;                // 204 = 80% of 255
                int target;
                bool flashFrame = false;
                bool breathFrame = false;      // breathing states are ABSOLUTE, never eased
                if (want == 0) { target = 0; breathFrame = true; }
                else if (want == 2)
                {
                    // The capture cue runs its OWN envelope (wind-up, burst, short fade): an absolute
                    // brightness per frame, never something to ease towards.
                    target = FlashAlpha(unchecked(Environment.TickCount - _flashStart));
                    flashFrame = true;
                }
                else if (want == 1) { target = FULL; breathFrame = true; }
                else if (want == 8) { target = HoldingAlpha(Environment.TickCount); breathFrame = true; }
                else if (want == 7) { target = 255; breathFrame = true; }
                else if (want == 4) target = FULL;         // steady red, no breathing
                else if (want == 6)
                {
                    target = HumanYieldAlpha(Environment.TickCount);
                    breathFrame = true;
                }
                else if (want == 5)
                {
                    // ASK: red like a stop, but at TWICE the cyan breath rate (1250 ms vs 2500 ms)
                    // and a full swing — so the pulse is unmistakable at a glance. Human spec
                    // 2026-11-04, raised the same day after review: the first floor (25) still
                    // read as too dim at the trough; the whole band moved up to 50..140.
                    double askPhase = (Environment.TickCount % 1250) / 1250.0;
                    target = 95 + (int)(Math.Sin(askPhase * 2 * Math.PI) * 45);
                    breathFrame = true;
                }
                else
                {
                    // Faint blue "thinking", breathing so a still screen still shows life.
                    // 2.5 s cycle = 20% faster than the original 3.0 s.
                    // Human spec 2026-11-04, raised the same day after review: the first floor
                    // (25) still read as "going dark" at the trough; the whole band moved up to
                    // 50..140 — the halo stays clearly visible at its dimmest while the breathing
                    // contrast (swing 90) is preserved.
                    double phase = (Environment.TickCount % 2500) / 2500.0;
                    target = 95 + (int)(Math.Sin(phase * 2 * Math.PI) * 45);
                    breathFrame = true;
                }

                // In enhanced mode only, merge adjacent alpha-only uploads of
                // the same idle bitmap. Keep pumping and checking state at the
                // normal cadence. Never defer a cue, transition or failed frame.
                bool idle = want == 3 && enhancedIdle;
                if (!idle) idlePresented = retryIdle = false;
                if (idle && idlePresented && visible && !repaint && !flashFrame &&
                    unchecked((uint)(Environment.TickCount - lastIdlePresent)) < 32u)
                    target = alpha;

                // Exponential ease, deliberately slow: the blue border glides between
                // states over ~1.5-2 s (the user asked for a gradient, never a blink).
                // The yellow screenshot cue keeps a middling speed so it still reads as
                // an event without lingering on screen.
                int diff = target - alpha;
                // The cue AND the breathing states are absolute: an envelope that is then smoothed
                // by a ~430 ms ease cannot show a 1250 ms pulse. Steady states keep the glide.
                if (flashFrame || breathFrame) alpha = target;
                else if (diff != 0)
                {
                    double k = (curBitmap == 2 ? 0.30 : 0.028);
                    int step = (int)Math.Round(diff * k);
                    if (step == 0) step = diff > 0 ? 1 : -1;
                    alpha += step;
                    if ((diff > 0 && alpha > target) || (diff < 0 && alpha < target)) alpha = target;
                    if (alpha < 0) alpha = 0;
                    if (alpha > 255) alpha = 255;
                }

                // Present on a new bitmap, a moving alpha, or a cue frame (see the flags above).
                if (diff != 0 || repaint || flashFrame || retryIdle)
                {
                    BLENDFUNCTION bf = new BLENDFUNCTION();
                    bf.BlendOp = AC_SRC_OVER; bf.BlendFlags = 0;
                    bf.SourceConstantAlpha = (byte)alpha; bf.AlphaFormat = AC_SRC_ALPHA;
                    if (alpha > 0)
                    {
                        if (!visible)
                        {
                            ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                            SetWindowPos(hwnd, new IntPtr(-1), vx, vy, vw, vh, 0x0004 | 0x0010 | 0x0040);
                            visible = true;
                        }
                        _rendererStage = "presenting";
                        Volatile.Write(ref _lastAttemptWant, want);
                        Volatile.Write(ref _lastAttemptSerial, preparationSerial);
                        if (want == 7) Volatile.Write(ref _lastAttemptedPreparationSerial, preparationSerial);
                        Interlocked.Increment(ref _presentAttempts);
                        bool presented = UpdateLayeredWindow(hwnd, screenDc, ref dst, ref size, memDc, ref src, 0, ref bf, ULW_ALPHA);
                        int nativeError = presented ? 0 : Marshal.GetLastWin32Error();
                        if (idle)
                        {
                            idlePresented = presented;
                            retryIdle = !presented;
                            if (presented) lastIdlePresent = Environment.TickCount;
                        }
                        if (presented)
                        {
                            _lastPresentTick = Environment.TickCount;
                            Interlocked.Increment(ref _presentSuccesses);
                        }
                        else
                        {
                            bool firstFailure = Volatile.Read(ref _lastFailedSerial) != preparationSerial;
                            _lastFailedError = nativeError;
                            Volatile.Write(ref _lastFailedWant, want);
                            Volatile.Write(ref _lastFailedSerial, preparationSerial);
                            if (firstFailure) Program.AuditRecord("GLOW-PRESENT-FAILED", "serial=" + preparationSerial + "; want=" + want + "; win32=" + nativeError);
                            if (want == 7 && !PreparationVisible && Volatile.Read(ref _rebuiltSerial) != preparationSerial)
                            {
                                Volatile.Write(ref _rebuiltSerial, preparationSerial);
                                return true;
                            }
                        }
                        if (presented && want == 7 && !PreparationVisible)
                        {
                            PreparationPresented(preparationSerial);
                        }
                        if (presented && want == 7 && preparationElapsed >= PreparationMs)
                        {
                            Volatile.Write(ref _completedPreparation, preparationSerial);
                            PreparationFrame.Set();
                        }
                    }
                    else if (visible) { ShowWindow(hwnd, SW_HIDE); visible = false; }
                }
                PumpOverlayMessages(hwnd);
                int delay = 16;
                if (want == 7 && PreparationVisible && !PreparationComplete)
                    delay = Math.Max(1, Math.Min(delay, PreparationMs - VisibleElapsed()));
                Thread.Sleep(delay);
            }
        }

        // Thin, square screen-edge rails leave the application itself completely clear.
        // Each pixel belongs to exactly one inset ring: corners meet without gaps or
        // overlapping hot spots. Human request 2026-11-04, doubled the same day after
        // review: the bloom must span 1.6 cm of physical screen for every colour, not
        // the old fixed eight pixels (which read as a hairline on a 2560x1600 panel at
        // 175%), so the ring count below is derived from the overlay window's own DPI:
        // ~60 rings at 96 dpi, ~106 at 168.
        static int EdgeRailThickness()
        {
            // Offscreen painting (visual fixtures) has no window; GetDpiForWindow then
            // fails and the 96-dpi fallback keeps the fixture geometry deterministic.
            uint dpi = 96;
            IntPtr window = _hwnd;
            if (window != IntPtr.Zero)
            {
                uint live = Native.GetDpiForWindow(window);
                if (live > 0) dpi = live;
            }
            int rings = (int)Math.Round(1.6 / 2.54 * dpi);   // 1.6 cm in this panel's pixels
            return Math.Max(8, Math.Min(rings, 192));
        }

        // The fixed eight-ring ramp was {244,216,94,53,30,16,8,3}: two bright core
        // rings, then a falloff to near zero. Same profile here, stretched over the
        // DPI-derived width: ring 0-1 keep their core alpha, rings 2..n-1 decay
        // geometrically from 94 down to ~3 at the innermost ring.
        static int EdgeRailAlpha(int ring, int rings)
        {
            if (ring == 0) return 244;
            if (ring == 1) return 216;
            return (int)Math.Round(94 * Math.Pow(3.0 / 94.0, (double)(ring - 2) / (rings - 3)));
        }

        static void PaintEdgeRail(System.Drawing.Graphics g, Rectangle bounds, Color tint)
        {
            int rings = EdgeRailThickness();
            var smoothing = g.SmoothingMode;
            g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.None;
            try
            {
                for (int i = 0; i < rings; i++)
                {
                    int alpha = EdgeRailAlpha(i, rings);
                    int x = bounds.Left + i, y = bounds.Top + i;
                    int width = bounds.Width - 2 * i, height = bounds.Height - 2 * i;
                    if (width <= 0 || height <= 0) break;
                    Color start = Color.FromArgb(alpha, Math.Min(255, tint.R + 18), Math.Min(255, tint.G + 14), Math.Min(255, tint.B + 8));
                    Color end = Color.FromArgb(alpha, tint.R, tint.G, tint.B);
                    using (var brush = new System.Drawing.Drawing2D.LinearGradientBrush(
                        new RectangleF(bounds.X, bounds.Y, Math.Max(1, bounds.Width), Math.Max(1, bounds.Height)), start, end, 32f))
                    {
                        g.FillRectangle(brush, x, y, width, 1);
                        if (height > 1) g.FillRectangle(brush, x, y + height - 1, width, 1);
                        if (height > 2)
                        {
                            g.FillRectangle(brush, x, y + 1, 1, height - 2);
                            if (width > 1) g.FillRectangle(brush, x + width - 1, y + 1, 1, height - 2);
                        }
                    }
                }
            }
            finally { g.SmoothingMode = smoothing; }
        }

        static Rectangle OverlayDisplay(int w, int h)
        {
            var display = new Rectangle(0, 0, w, h);
            if (w == Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN) && h == Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN))
            {
                display = Screen.PrimaryScreen.Bounds;
                display.Offset(-Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN), -Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN));
            }
            return display;
        }

        // WDA_EXCLUDEFROMCAPTURE must not be sent on older Windows, where its fallback
        // can black out the covered image. Unsupported APIs simply leave the overlay visible.
        static void TryExcludeOverlayFromCapture(IntPtr hwnd)
        {
            try
            {
                object build = Microsoft.Win32.Registry.GetValue(
                    @"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion", "CurrentBuildNumber", null);
                int number;
                if (int.TryParse(Convert.ToString(build), out number) && number >= 19041)
                    SetWindowDisplayAffinity(hwnd, 0x00000011);
            }
            catch { /* display preference only; never changes control or capture behavior */ }
        }

        public static int HoldingAlpha(int tick)
        { return 120 + (int)Math.Round(42 * (1 - Math.Cos((unchecked((uint)tick) % 2500) * 2 * Math.PI / 2500.0))); }

        static void PaintBlue(IntPtr bits, int w, int h, bool intense)
        {
            WithGraphics(bits, w, h, delegate(System.Drawing.Graphics g) {
                PaintEdgeRail(g, new Rectangle(0, 0, w, h), intense
                    ? Color.FromArgb(49, 116, 248) : Color.FromArgb(36, 206, 216));
            });
        }

        public static int HumanYieldAlpha(int tick)
        { return 90 + (int)Math.Round(35 * (1 - Math.Cos((unchecked((uint)tick) % 2800) * 2 * Math.PI / 2800.0))); }
        static void PaintHumanYield(IntPtr bits, int w, int h)
        {
            WithGraphics(bits, w, h, delegate(System.Drawing.Graphics g) {
                Color tint = Color.FromArgb(238, 190, 102);
                PaintEdgeRail(g, new Rectangle(0, 0, w, h), tint);
                PaintStatusChip(g, w, h, "已让出键鼠 · 静默 3 秒后接续", tint);
            });
        }

        static void PaintPreparation(IntPtr bits, int w, int h, int elapsed)
        {
            WithGraphics(bits, w, h, delegate(System.Drawing.Graphics g) {
                Color tint = Color.FromArgb(166, 139, 250);
                PaintEdgeRail(g, new Rectangle(0, 0, w, h), tint);
                Rectangle display = OverlayDisplay(w, h);
                float scale = Math.Max(1f, Math.Min(1.25f, display.Width / 1920f));
                float bw = Math.Min(408 * scale, display.Width - 24), bh = 64 * scale;
                float x = display.Left + (display.Width - bw) / 2, y = display.Top + 10 * scale;
                float progress = Math.Max(0f, Math.Min(1f, elapsed / (float)PreparationMs));
                using (var shape = new System.Drawing.Drawing2D.GraphicsPath())
                using (var fill = new System.Drawing.Drawing2D.LinearGradientBrush(new RectangleF(x, y, bw, bh),
                    Color.FromArgb(224, 23, 27, 39), Color.FromArgb(224, 35, 31, 53), 0f))
                using (var outline = new Pen(Color.FromArgb(110, tint), 1f))
                using (var title = new Font("Microsoft YaHei UI", 12.5f * scale, FontStyle.Bold))
                using (var detail = new Font("Microsoft YaHei UI", 9f * scale))
                using (var white = new SolidBrush(Color.FromArgb(255, 246, 247, 253)))
                using (var soft = new SolidBrush(Color.FromArgb(238, 183, 188, 207)))
                using (var ring = new Pen(Color.FromArgb(70, tint), 2 * scale))
                using (var accent = new Pen(Color.FromArgb(245, tint), 2 * scale))
                using (var track = new SolidBrush(Color.FromArgb(52, tint)))
                using (var bar = new System.Drawing.Drawing2D.LinearGradientBrush(
                    new RectangleF(x + 48 * scale, y + 56 * scale, bw - 64 * scale, 2 * scale),
                    Color.FromArgb(220, 167, 139, 250), Color.FromArgb(235, 96, 165, 250), 0f))
                {
                    AddRound(shape, x, y, bw, bh, 14 * scale); g.FillPath(fill, shape); g.DrawPath(outline, shape);
                    g.DrawEllipse(ring, x + 16 * scale, y + 20 * scale, 20 * scale, 20 * scale);
                    if (progress > 0) g.DrawArc(accent, x + 16 * scale, y + 20 * scale, 20 * scale, 20 * scale, -90, 360 * progress);
                    g.DrawString("即将开始操作，请暂停键鼠", title, white, x + 48 * scale, y + 9 * scale);
                    g.DrawString("Ctrl+Esc 暂停", detail, soft, x + 48 * scale, y + 34 * scale);
                    string remaining = (Math.Max(0, PreparationMs - elapsed) / 1000.0).ToString("0.0") + " 秒后开始";
                    SizeF size = g.MeasureString(remaining, detail);
                    g.DrawString(remaining, detail, soft, x + bw - 16 * scale - size.Width, y + 34 * scale);
                    g.FillRectangle(track, x + 48 * scale, y + 56 * scale, bw - 64 * scale, 2 * scale);
                    if (progress > 0) g.FillRectangle(bar, x + 48 * scale, y + 56 * scale, (bw - 64 * scale) * progress, 2 * scale);
                }
            });
        }

        static void PaintStatusChip(System.Drawing.Graphics g, int w, int h, string text, Color tint)
        {
            Rectangle display = OverlayDisplay(w, h);
            float scale = Math.Max(1f, Math.Min(1.25f, display.Width / 1920f));
            using (var font = new Font("Microsoft YaHei UI", 9f * scale))
            {
                SizeF measured = g.MeasureString(text, font);
                float bw = Math.Min(measured.Width + 38 * scale, display.Width - 24), bh = 28 * scale;
                float x = display.Left + (display.Width - bw) / 2, y = display.Top + 8 * scale;
                using (var shape = new System.Drawing.Drawing2D.GraphicsPath())
                using (var fill = new SolidBrush(Color.FromArgb(222, 22, 26, 36)))
                using (var outline = new Pen(Color.FromArgb(90, tint), 1f))
                using (var accent = new SolidBrush(Color.FromArgb(255, tint)))
                using (var ink = new SolidBrush(Color.FromArgb(250, 235, 239, 248)))
                {
                    AddRound(shape, x, y, bw, bh, 12 * scale); g.FillPath(fill, shape); g.DrawPath(outline, shape);
                    g.FillEllipse(accent, x + 12 * scale, y + 11 * scale, 6 * scale, 6 * scale);
                    g.DrawString(text, font, ink, x + 24 * scale, y + (bh - measured.Height) / 2);
                }
            }
        }

        static void PaintStop(IntPtr bits, int w, int h)
        {
            WithGraphics(bits, w, h, delegate(System.Drawing.Graphics g) {
                Color tint = Color.FromArgb(240, 84, 102);
                PaintEdgeRail(g, new Rectangle(0, 0, w, h), tint);
                PaintStatusChip(g, w, h, "操作已暂停 · Ctrl+Alt+R 继续", tint);
            });
        }

        static void PaintFlash(IntPtr bits, int w, int h)
        {
            int fx = _fx, fy = _fy, fw = _fw, fh = _fh;
            if (fw <= 0 || fh <= 0) { fx = 0; fy = 0; fw = w; fh = h; }
            if (fx < 0) { fw += fx; fx = 0; }
            if (fy < 0) { fh += fy; fy = 0; }
            if (fx + fw > w) fw = w - fx;
            if (fy + fh > h) fh = h - fy;
            if (fw < 8 || fh < 8) { fx = 0; fy = 0; fw = w; fh = h; }
            WithGraphics(bits, w, h, delegate(System.Drawing.Graphics g) {
                PaintEdgeRail(g, new Rectangle(fx, fy, fw, fh), Color.FromArgb(247, 193, 62));
            });
        }

        static void WithGraphics(IntPtr bits, int w, int h, Action<System.Drawing.Graphics> draw)
        {
            using (System.Drawing.Bitmap bmp = new System.Drawing.Bitmap(w, h, w * 4,
                       System.Drawing.Imaging.PixelFormat.Format32bppPArgb, bits))
            {
                using (System.Drawing.Graphics g = System.Drawing.Graphics.FromImage(bmp))
                {
                    g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
                    g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
                    g.Clear(System.Drawing.Color.Transparent);
                    draw(g);
                }
            }
        }

        static void AddRound(System.Drawing.Drawing2D.GraphicsPath p, float x, float y, float w, float h, float r)
        {
            if (r < 1) r = 1;
            p.AddArc(x, y, r * 2, r * 2, 180, 90);
            p.AddArc(x + w - r * 2, y, r * 2, r * 2, 270, 90);
            p.AddArc(x + w - r * 2, y + h - r * 2, r * 2, r * 2, 0, 90);
            p.AddArc(x, y + h - r * 2, r * 2, r * 2, 90, 90);
            p.CloseFigure();
        }
    }

    // ---------- emergency stop ----------
    // Ctrl+Esc pauses; Ctrl+Alt+R clears that pause; Ctrl+Alt+Q ends the cycle.
    // Other physical input uses automatic handoff and never writes STOP.
    static class Panic
    {
        public static readonly IntPtr OwnMagic = new IntPtr(0x44534831); // 'DSH1'
        static volatile bool _engaged;
        // Ctrl+Alt+Q is FINAL: after it the worker shows NO border and runs NO human monitor.
        // ONLY Ctrl+Alt+R brings the session back (human's model, 2026-09-12: "R 就是要恢复监测";
        // "按住 Q 之后你再也不该亮红灯"). Nothing else may clear this flag — see the note on
        // AgentActed(), where an earlier version quietly undid Q and lit the box again.
        static volatile bool _exited = false;

        // WHO ended it, WHEN, and on WHAT EVIDENCE (2026-09-13). The record used to be one sentence
        // — "human hit Ctrl+Alt+Q" — written by two different detectors and readable nowhere else,
        // so a latch nobody could attribute was handed back to the human as an accusation ("you
        // pressed Ctrl+Alt+Q") two minutes later, in a DIFFERENT session, while the indicator was
        // still breathing cyan. A claim about the human's keyboard has to name its witness.
        static volatile string _exitSource = "";      // hook | poll | agent | adopted
        static volatile string _exitAt = "";
        static volatile string _exitEvidence = "";

        // ---- WHOSE Ctrl AND Alt? (2026-09-13, the "我什么都没有动" report) ---------------------
        // GetAsyncKeyState reports the ASYNC state: it cannot tell the human's Ctrl from one THIS
        // worker injected (RefocusWindow taps Alt on purpose, ReleaseStuck releases modifiers), and
        // it is also what makes AltGr read as Ctrl+Alt on layouts that define it. Judging a chord on
        // that state alone is how "the human hit Ctrl+Alt+Q" could be produced by a chord the human
        // never touched. The low-level hook is the ONE witness that sees dwExtraInfo and can say
        // whose key it was — so the chord is judged on ITS record, and the async state must agree.
        static volatile bool _humanCtrl = false, _humanAlt = false;
        static readonly HashSet<uint> HumanModifiers = new HashSet<uint>();
        public static bool HumanCtrlDown { get { return _humanCtrl; } }
        public static bool HumanAltDown { get { return _humanAlt; } }

        /// THE ONE classification of a keyboard event, and the ONLY place the human-modifier track is
        /// updated (D, 2026-09-13). `dwExtraInfo == OwnMagic` identifies OUR OWN input; the OS's
        /// LLKHF_INJECTED flag identifies every OTHER program's injection. Only a key that is neither
        /// counts as "a hand on this keyboard" — and that answer is what the brake, the chord
        /// detectors and the evidence line all read, so it must exist exactly once. The hook calls
        /// this, and the `keyClass` diagnostic op calls the SAME function, so a test measures the
        /// production transition instead of re-implementing it.
        public static bool ClassifyAndTrackKey(uint vkCode, bool down, bool up, IntPtr extraInfo, uint flags)
        {
            bool ours = extraInfo == OwnMagic;
            bool injected = (flags & Native.LLKHF_INJECTED) != 0;
            bool human = !ours && !injected;
            if (human && (down || up))
            {
                lock (HumanModifiers)
                {
                    if (IsCtrlVk(vkCode) || IsAltVk(vkCode))
                    { if (down) HumanModifiers.Add(vkCode); if (up) HumanModifiers.Remove(vkCode); }
                    _humanCtrl = HumanModifiers.Any(IsCtrlVk);
                    _humanAlt = HumanModifiers.Any(IsAltVk);
                }
            }
            return human;
        }

        /// Zero the track (test seam only: a fixture must be able to start from a known state).
        public static void ResetHumanTrack()
        { lock (HumanModifiers) { HumanModifiers.Clear(); _humanCtrl = false; _humanAlt = false; } }
        static void ReconcileModifiers(bool ctrl, bool alt)
        {
            lock (HumanModifiers)
            {
                if (!ctrl) { HumanModifiers.RemoveWhere(IsCtrlVk); _humanCtrl = false; }
                if (!alt) { HumanModifiers.RemoveWhere(IsAltVk); _humanAlt = false; }
            }
        }

        /// Are ANOTHER program's injected keys the human's? NO — never, and this is not configurable.
        /// `flags & LLKHF_INJECTED` means some process called SendInput on its own behalf; the answer
        /// to "did a hand on this keyboard do it" is then "no", and a policy knob that could relax
        /// that would turn the one honest field we have back into a guess. (A remote-control session's
        /// keys are injected too: they are not counted as human input, and that consequence is stated
        /// in the delivery notes rather than papered over with a trust switch.)
        // Read-only views of the record, for `probe`: an exit is a fact about the machine, so it has
        // to be checkable without reading a file and without trusting anyone's prose.
        public static string ExitSource { get { return _exitSource; } }
        public static string ExitAt { get { return _exitAt; } }
        public static string ExitEvidence { get { return _exitEvidence; } }
        static bool IsCtrlVk(uint vk) { return vk == Native.VK_CONTROL || vk == 0xA2 || vk == 0xA3; }
        static bool IsAltVk(uint vk) { return vk == Native.VK_MENU || vk == 0xA4 || vk == 0xA5; }

        // Ctrl+Alt+Q must hold ACROSS worker restarts — this process gets replaced (every deploy
        // kills it) and a fresh worker has no memory of Q, which is why the box kept coming back.
        // So the latch is persisted exactly like the brake: an EXITED marker on disk. Every worker
        // adopts it, and the ONLY thing that clears it is the agent calling a computer-use op —
        // the human's own words (2026-09-12): "下次再亮起，必须是我又让你调用 computer use 之后".
        static string ExitMarkerPath()
        {
            // Overridable so a TEST can point the whole exit latch at a temp directory: the real
            // record in %LOCALAPPDATA% is live evidence for a real incident and no test may move it.
            // Same shape as ResolveStopPath()'s DSH_COMPUTER_USE_STOP_FILE.
            try
            {
                string env = Environment.GetEnvironmentVariable("DSH_COMPUTER_USE_EXIT_FILE");
                if (!string.IsNullOrEmpty(env)) return env;
            }
            catch { }
            string dir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "dsh-computer-use");
            return Path.Combine(dir, "EXITED");
        }

        /// The record on disk: the sentence, then the fields a human or an agent can CHECK.
        static string ExitRecordText(string why)
        {
            StringBuilder sb = new StringBuilder();
            sb.Append(why);
            sb.Append(Environment.NewLine).Append("source=").Append(_exitSource);
            sb.Append(Environment.NewLine).Append("at=").Append(_exitAt);
            if (!string.IsNullOrEmpty(_exitEvidence))
                sb.Append(Environment.NewLine).Append("evidence=").Append(_exitEvidence);
            sb.Append(Environment.NewLine)
              .Append("note=Ctrl+Alt+R re-arms (human only); a new computer-use cycle is opened by the plugin on the first computer_* call of a later turn");
            return sb.ToString();
        }

        static string MarkerLine(string prefix)
        {
            try
            {
                string[] lines = File.ReadAllLines(ExitMarkerPath());
                foreach (string l in lines)
                    if (l != null && l.StartsWith(prefix, StringComparison.Ordinal))
                        return l.Substring(prefix.Length).Trim();
            }
            catch { }
            return "";
        }

        /// Something a human can check without reading the code: what was measured, by which
        /// witness, when. This is the ONLY form in which an exit may be reported outwards —
        /// the plugin quotes it verbatim instead of telling the human what they did.
        public static string ExitSummary()
        {
            string s = string.IsNullOrEmpty(_why) ? "Ctrl+Alt+Q" : _why;
            if (!string.IsNullOrEmpty(_exitAt)) s += " at " + _exitAt;
            if (!string.IsNullOrEmpty(_exitSource)) s += " (source=" + _exitSource + ")";
            if (!string.IsNullOrEmpty(_exitEvidence)) s += " [" + _exitEvidence + "]";
            return s;
        }

        /// The ONE teardown of a dead cycle. A DETECTED exit and an ADOPTED one must be
        /// indistinguishable from outside: sharing this is what keeps "exited" from being a flag
        /// that leaves the cyan breathing border and the monitors running (the human's report).
        static void ApplyExitTeardown()
        {
            // THE ORDERED BOUNDARY (Codex review #1, 2026-09-13). Every consumer of "the cycle is
            // live" — lighting it in the dispatcher, arming its monitors, raising a brake — and the
            // exit that ends it share this ONE lock. A Ctrl+Alt+Q landing on the hook/poll thread can
            // therefore only happen entirely BEFORE such a transition (which then refuses: nothing is
            // lit) or entirely AFTER it (and then this teardown clears what it lit). The old code
            // computed `cycleOp = ... && !Panic.Exited` and then wrote CycleLit/Arm()/Thinking as
            // separate statements, so a Q between the check and the write re-lit a dead cycle.
            lock (SyncLock)
            {
                Program.InvalidateActiveInput();
                _temporary = null;
                _engaged = false;
                _stopped = false;
                CycleLit = false;             // R2: the cycle is dead and must not be revived by anyone
                _controlsReleased = true;
                Disarm();                     // ... and its monitors die WITH it, not at the next turn
                SceneControl.Reset();
                try { Glow.Kill(); } catch { }
                try { Glow.Ask(false); } catch { }
                try { Glow.Stopped(false); } catch { }
                // EXIT PRIORITY IS UNTOUCHED BY A FAILED RELEASE (2026-09-13): the EXITED record is
                // the authority and the light derivation returns 0 while it stands, so a STOP that
                // could not be deleted must not — and does not — bring the red back. The result is
                // deliberately ignored here; the audit line records it.
                if (!DeleteStopFile())
                    Program.AuditRecord("EXIT-STOP-RELEASE-FAILED",
                        "teardown could not delete the STOP file: " + LastStopError + " — the exit still stands");
            }
        }

        /// Light a live cycle — the ONLY way CycleLit/Arm/Thinking are turned on for a new cycle op.
        /// Returns false when the cycle is already dead. Atomic with Panic.Exit (same lock).
        public static bool TryLightCycle(int thinkMs)
        {
            lock (SyncLock)
            {
                if (_exited) return false;
                if (!CycleLit) { Program.ResetKickoffFocus(); Program.ForegroundGuard.Reset(); }
                _controlsReleased = false;
                CycleLit = true;      // an agent cycle is live: cyan is on (R1)
                Arm();                // "Computer use 一旦启用，立即挂打断监听"
                // A BRAKE OUTRANKS "THINKING" (cold-start bug, 2026-09-13): if a stop is already
                // standing — inherited at startup, or raised in another process — the cycle lights
                // but the light must show the ordinary PAUSE red, not cyan. Painting thinking here
                // is what made the first signed op hide a brake the human had already set.
                if (_engaged || _stopped)
                {
                    SceneControl.Reset();
                try { Glow.Kill(); } catch { }
                    try { Glow.Stopped(true); } catch { }
                    // START the overlay too: `Thinking()` was the only thing that ever did, so a
                    // cycle whose FIRST call arrives with a brake already standing painted nothing at
                    // all (measured: cycleLit/armed/stopped all true, want 0). Same call SyncFromFile
                    // uses when it shows the red.
                    try { Glow.Reveal(); } catch { }
                }
                else
                {
                    Glow.Thinking(thinkMs);
                }
                return true;
            }
        }
        public static bool TryEndCycle()
        {
            SyncExitedFromFile(); SyncFromFile();
            lock (SyncLock)
            {
                if (_engaged || _stopped || PauseRequested || ExitRequested) return false;
                if (HumanActive) return false;
                Program.ReleaseOwnedInputs();
                if (Program.OwnedInputCount != 0) return false;
                _controlsReleased = true;
                CycleLit = false;
                Disarm(); Glow.Kill();
                Program.ReleaseDesktopOwnership();
                return !Program.DesktopOwned;
            }
        }

        /// Was the record written after this process started? Only then is it news rather than an
        /// inherited fact. (The record carries its own `at=` line precisely so this is answerable
        /// without guessing from file timestamps.)
        static bool RecordIsNewerThanProcess()
        {
            try
            {
                DateTime rec;
                if (!DateTime.TryParse(_exitAt, out rec)) return false;
                return rec >= Process.GetCurrentProcess().StartTime.AddSeconds(-1);
            }
            catch { return false; }
        }

        public static void SyncExitedFromFile()
        {
            // THE WHOLE ADOPTION IS ONE TRANSACTION (Codex review, 2026-09-13). Judging the record,
            // reading it and setting `_exited` used to sit OUTSIDE SyncLock, while AgentCalling
            // cleared the record and `_exited` INSIDE it — so the poll thread could judge a record
            // that a `resume` then deleted, and carry on to tear down a cycle that had just been
            // opened, leaving the flag and the machine disagreeing. Everything below happens under
            // the same lock AgentCalling and Exit use.
            //
            // SCOPE, stated honestly: this ordering is IN-PROCESS. Other worker processes share the
            // record FILE, not this lock, so the compare-and-delete in AgentCalling is atomic against
            // THIS process's writers only; against another process the record's own text is the
            // defence (a resume refuses a record that no longer matches what the opener saw). Nothing
            // here claims machine-wide atomicity, and no test may assert it.
            bool announce = false;
            bool adopted = false;
            lock (SyncLock)
            {
                if (_exited) return;
                try
                {
                    if (!File.Exists(ExitMarkerPath())) return;
                    _exited = true;
                    string first = "";
                    try
                    {
                        string[] lines = File.ReadAllLines(ExitMarkerPath());
                        if (lines != null && lines.Length > 0 && lines[0] != null) first = lines[0].Trim();
                    }
                    catch { }
                    _why = first.Length > 0 ? first : "Ctrl+Alt+Q";
                    string src = MarkerLine("source=");
                    _exitSource = src.Length > 0 ? (src + "/adopted") : "adopted";
                    _exitAt = MarkerLine("at=");
                    string ev = MarkerLine("evidence=");
                    _exitEvidence = ev.Length > 0 ? ev : "";
                    // 2026-09-13: adopting the record used to flip ONE flag and nothing else, so this
                    // process said "exited" while its own cyan border kept breathing and its monitors
                    // stayed armed. An adopted exit is an exit: same teardown, same silence.
                    ApplyExitTeardown();
                    // A DETECTED EXIT AND AN ADOPTED ONE MUST CLEAN UP THE SAME WAY (bug, 2026-09-13):
                    // Exit() releases held input, but this adoption path tore down without it, so a
                    // Shift this agent was holding stayed DOWN after another process's Ctrl+Alt+Q —
                    // and the KEYUP that would have released it is now refused by the injection gate.
                    // The release runs OUTSIDE the lock (below), once per adoption: `_exited` is already
                    // true, so Exit()/a second poll tick cannot run it again, and ReleaseStuck() itself
                    // only releases what the OS says is still down — no duplicate, no ghost lift.
                    adopted = true;
                    Program.AuditRecord("EXIT-ADOPTED", ExitSummary());
                    // Announce ONLY a record that appeared while THIS process was already alive. An
                    // inherited record is history — the plugin settles it at a later real call — and
                    // re-announcing it is how a 01:17:44 exit came back as a fresh "the human just
                    // pressed Ctrl+Alt+Q" notice in a session that started at 01:19.
                    announce = RecordIsNewerThanProcess();
                }
                catch { }
            }
            // OUTSIDE the lock: Notify writes to stdout, and a full pipe must never hold the lock the
            // exit and the cycle-opener share.
            if (adopted) { ReleaseStuck(); Program.ReleaseDesktopOwnership(); }
            if (announce) Notify("exit", ExitSummary());
        }

        /// The plugin says a NEW CYCLE may begin (it sends this from the ONE place a real call opens
        /// one, lib/index.js ensureCycle): the ONLY place Ctrl+Alt+Q's latch is released.
        ///
        /// `expectExit` is the record text the CALLER saw when it decided to open a cycle ("" = it saw
        /// no record at all). Under the same lock that Exit() writes the record in, this re-reads it
        /// and REFUSES when it no longer matches: an exit that landed while the opener was spawning a
        /// worker or writing to stdin is NEWER than the caller's decision, and clearing it here is
        /// exactly how a Ctrl+Alt+Q gets undone. Returns false when that newer record stands.
        public static bool AgentCalling(string expectExit)
        {
            lock (SyncLock)
            {
                // Deliberately does NOT Arm(). Arming belongs to a LIVE CYCLE and happens in the
                // dispatcher when the plugin's first `__cycle` op of the turn arrives. Arming here
                // left the human monitors running through turns that never touched this machine.
                // UNCONDITIONALLY clears when it does proceed (2026-09-13): the old `if (!_exited)
                // return;` made it a NO-OP on exactly the process that needed it — the plugin writes
                // `resume` the instant the worker says `ready`, while a fresh worker adopts the record
                // only on its first poll tick, so the ONE call that exists to release the latch raced
                // the adoption and lost, leaving the record alive for hours with a live worker on it.
                if (expectExit != null)
                {
                    string found = ReadMarkerText();
                    if (found == null)
                    {
                        // NULL IS NOT "NO RECORD" (API bug, 2026-09-13): the file exists but could not
                        // be read. Reporting that as "" made a locked record look like an empty one —
                        // and an empty one is exactly what a caller who also failed to read it expects.
                        LastResumeError = "the exit record exists but could not be READ (held open by another process?) — refusing to clear it";
                        Program.AuditRecord("RESUME-REFUSED", LastResumeError);
                        return false;
                    }
                    if (found != expectExit)
                    {
                        LastResumeError = "the exit record changed while the cycle was opening; expected " +
                            expectExit.Length + " bytes, found " + found.Length + " — the newer record stands";
                        Program.AuditRecord("RESUME-REFUSED", LastResumeError);
                        return false;
                    }
                }
                // CLEAR IT FOR REAL, THEN BELIEVE IT (API bug, 2026-09-13). This used to flip
                // `_exited = false` FIRST and then delete inside a swallowing try/catch, returning
                // true unconditionally: with the record held open by another process (FileShare.Read
                // makes it readable but undeletable) `resume` answered cycleOpen:true while the record
                // was still on disk — the in-memory flag said "no exit" and the disk said "exit", and
                // a signed op then lit the cycle (measured: cycleLit/armed=true, exited=false, EXITED
                // still present). Success is now conditional on the record actually being gone.
                string path = ExitMarkerPath();
                if (File.Exists(path))
                {
                    try { File.Delete(path); }
                    catch (Exception ex)
                    {
                        LastResumeError = "the exit record could not be DELETED (" + ex.Message +
                            ") — the exit stands and nothing was cleared";
                        Program.AuditRecord("RESUME-REFUSED", LastResumeError);
                        return false;                     // _exited stays TRUE: flag and disk agree
                    }
                    if (File.Exists(path))
                    {
                        // Delete() returning without throwing is not proof: verify, do not assume.
                        LastResumeError = "the exit record is STILL PRESENT after a delete — the exit stands";
                        Program.AuditRecord("RESUME-REFUSED", LastResumeError);
                        return false;
                    }
                }
                _exited = false;                          // only now, and only because the disk agrees
                LastResumeError = "";
                return true;
            }
        }

        /// The record as it is on disk right now: its text, "" when there is GENUINELY NO FILE, and
        /// NULL when the file exists but could not be read. The distinction is the API bug this helper
        /// used to hide — a read failure must never be reported as "nothing to clear".
        public static string ReadMarkerText()
        {
            try
            {
                string p = ExitMarkerPath();
                if (!File.Exists(p)) return "";
                return File.ReadAllText(p);
            }
            catch { return null; }
        }

        /// Why the last resume was refused ("" when it succeeded) — carried into the op's error text.
        public static volatile string LastResumeError = "";
        static volatile string _why = "";
        static IntPtr _hook = IntPtr.Zero;
        static Native.LowLevelKeyboardProc _proc;      // keep alive: the GC must not collect it
        static IntPtr _mouseHook = IntPtr.Zero;
        static readonly uint CurrentPid = (uint)Process.GetCurrentProcess().Id;
        static readonly ManualResetEvent _hooksInitialized = new ManualResetEvent(false);
        static volatile bool _hooksReady;
        static Native.LowLevelMouseProc _mouseProc;    // same: the GC must not collect it
        static Thread _thread;

        public static bool Engaged { get { return _engaged; } }
        public static string Why { get { return _why; } }

        // ---- the brake is a fact about the MACHINE, not about one process --------------------
        //
        // 2026-09-13 incident: the human hit ESC while a ONE-SHOT `worker.exe --op click`
        // process — spawned by a shell script — was driving the mouse. The resident worker did
        // engage its own brake, but every fresh process starts with _engaged = false and simply
        // kept clicking, so from the human's chair the emergency stop did nothing at all:
        // "急停之后还在控制". The engaged state (and its reason) is therefore PERSISTED, and every
        // process — resident or one-shot, already running or started later — refuses to actuate
        // until a human re-arms it.
        static readonly object SyncLock = new object();
        static long _stopStamp = -1;

        static readonly string StopPath = ResolveStopPath();

        static string ResolveStopPath()
        {
            try
            {
                string env = Environment.GetEnvironmentVariable("DSH_COMPUTER_USE_STOP_FILE");
                if (!string.IsNullOrEmpty(env)) return env;
            }
            catch { }
            return Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "dsh-computer-use", "STOP");
        }

        public static string StopFilePath { get { return StopPath; } }

        static void WriteStopFile(string why)
        {
            lock (SyncLock)
            {
                try
                {
                    string dir = Path.GetDirectoryName(StopPath);
                    if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
                    File.WriteAllText(StopPath, why ?? "emergency stop", new UTF8Encoding(false));
                    _stopStamp = File.GetLastWriteTimeUtc(StopPath).Ticks;
                }
                catch { /* an unwritable brake file must not stop the brake from working */ }
            }
        }

        /// Release the brake by deleting the STOP file — and REPORT WHETHER IT REALLY WENT.
        ///
        /// Returns true only when the file is verified ABSENT afterwards. This method no longer
        /// touches `_engaged`/`_stopped`/`_why`: a failed delete must leave the brake standing, and
        /// the caller is the only one that knows what its own state change means. The old body
        /// swallowed the exception and set `_stopStamp = -1` unconditionally (bug, 2026-09-13, real
        /// FileShare.Read lock): Clear() and EndAsk then reported a release that had not happened
        /// — "the machine is YOURS AGAIN" with the STOP still on disk — and the next poll re-adopted
        /// it, so the receipt was wrong and the light drifted back to red.
        static bool DeleteStopFile()
        {
            lock (SyncLock)
            {
                try
                {
                    if (!File.Exists(StopPath)) { _stopStamp = -1; LastStopError = ""; return true; }
                    try { File.Delete(StopPath); }
                    catch (Exception ex) { LastStopError = ex.Message; return false; }
                    if (File.Exists(StopPath)) { LastStopError = "the STOP file is still present after a delete"; return false; }
                    _stopStamp = -1;
                    LastStopError = "";
                    return true;
                }
                catch (Exception ex) { LastStopError = ex.Message; return false; }
            }
        }

        /// Why the last STOP release failed ("" when it succeeded) — carried into audit lines.
        public static volatile string LastStopError = "";

        // ---- IDENTIFYING AN ASK'S STOP RECORD, SO AN ORPHAN IS DETECTABLE ---------------------
        //
        // merge-design.md §4. An ask writes `question\nsource=agent-ask\naskPid=<pid>`: the question
        // stays the FIRST line (that is what a human reads if they open the file), and the two
        // markers are what let the NEXT process tell "a live asker is waiting for this answer" from
        // "the asker is gone and nobody can ever wait for it". Without this the leaked brake of the
        // measured incident (`ENGAGE-ASK -> ENGAGE-ADOPTED`, no RELEASE, every op refused until a
        // human pressed Ctrl+Alt+R) was indistinguishable from a brake somebody still owned.

        /// The value of a `key=value` marker line, or null when the marker is absent.
        /// Matched anywhere in the text (not only at the start of a line) so a caller that has
        /// already trimmed/indented the text still gets the marker rather than a silent miss.
        static string StopMarker(string text, string prefix)
        {
            if (string.IsNullOrEmpty(text) || string.IsNullOrEmpty(prefix)) return null;
            string[] lines = text.Split('\n');
            for (int i = 0; i < lines.Length; i++)
            {
                string line = lines[i].Trim();
                if (line.StartsWith(prefix, StringComparison.Ordinal)) return line.Substring(prefix.Length).Trim();
            }
            return null;
        }

        /// The first line of the STOP record: the human-readable reason (the raw question, for an ask).
        static string FirstLine(string text)
        {
            if (string.IsNullOrEmpty(text)) return "";
            int nl = text.IndexOf('\n');
            return (nl < 0 ? text : text.Substring(0, nl)).Trim();
        }

        /// Is that pid a process that is still running? The whole orphan test rests on this one
        /// question, so it answers with a measurement and never guesses: a process that cannot be
        /// found is not running, and any failure to ask is answered "running" — the SAFE direction,
        /// because a false "running" only means an orphan is adopted (today's failure mode, curable
        /// with Ctrl+Alt+R), while a false "not running" would delete a live asker's brake.
        static bool PidIsRunning(int pid)
        {
            if (pid <= 0 || pid == Process.GetCurrentProcess().Id) return true;
            Process p = null;
            try
            {
                p = Process.GetProcessById(pid);
                return !p.HasExited;
            }
            catch { return false; }
            finally { if (p != null) { try { p.Dispose(); } catch { } } }
        }

        /// Sweep a STOP record left by an ask whose asker is GONE. Returns true only when the file
        /// was VERIFIED deleted, i.e. only when the caller must not adopt it.
        ///
        /// Never touches a human brake (no `source=agent-ask`), never touches a live asker's brake
        /// (its pid answers), and never touches our own (we are the asker: adopt it).
        static bool TrySweepOrphanAskStop(string text)
        {
            if (StopMarker(text, "source=") != "agent-ask") return false;   // human/agent brakes are never swept
            int pid;
            if (!int.TryParse(StopMarker(text, "askPid="), out pid) || pid <= 0) return false;
            if (pid == Process.GetCurrentProcess().Id) return false;        // our own live ask: adopt it
            if (PidIsRunning(pid)) return false;                            // another LIVE asker: adopt it
            if (!DeleteStopFile()) return false;                            // verified delete, or keep the brake
            Program.AuditRecord("ASK-ORPHAN-SWEPT",
                "an ask brake written by pid " + pid + " was swept: that process is gone and nobody can " +
                "wait for its answer; question=" + FirstLine(text));
            return true;
        }

        /// Adopt a stop written by ANY process — and honour a re-arm performed elsewhere.
        /// Called at startup and before every operation; costs one stat when nothing changed.
        public static void SyncFromFile()
        {
            lock (SyncLock)
            {
                try
                {
                    bool exists = File.Exists(StopPath);
                    long stamp = exists ? File.GetLastWriteTimeUtc(StopPath).Ticks : 0;
                    if (stamp == _stopStamp) return;                 // nothing changed since last look
                    _temporary = null;                              // inherited/replaced stop has no recovery claim
                    _stopStamp = stamp;
                    if (exists)
                    {
                        string why = "";
                        try { why = File.ReadAllText(StopPath); } catch { }
                        why = (why ?? "").Trim();
                        // THE ORPHAN SWEEP RUNS ON THE UNTRUNCATED TEXT (merge-design.md §4, item 2).
                        // The 240-char cut below would amputate the `askPid=` line of a long
                        // question — and a record that no longer names its asker is adopted instead
                        // of swept, which is precisely the leak this exists to remove.
                        if (TrySweepOrphanAskStop(why)) return;   // do NOT adopt a dead asker's brake
                        // DO NOT TAKE OWNERSHIP OF AN ADOPTED ASK BRAKE. Two independent audits, and a
                        // first attempt at exactly this, are why (2026-09-15):
                        //
                        //   * MINTING AN ID CANNOT WORK. The plugin's `endAsk` carries the id the DEAD
                        //     process issued, but `_askSeq` is reset NOWHERE, so a fresh process mints 1
                        //     for its first ask, 2 for its second, ... The adopter's minted id therefore
                        //     coincides with the dead asker's ONLY when that asker's ask was its first.
                        //     From the session's second ask onward the release is refused again and the
                        //     freeze returns — with a green guard, because the guard hardcoded askId 1.
                        //   * TAKING OWNERSHIP CAN DELETE A LIVE ASKER'S BRAKE. Adoption is gated on the
                        //     RECORD's text, not on the asker being dead: `PidIsRunning` only makes the
                        //     SWEEP decline. A live asker's brake would then answer to an id that is also
                        //     the adopter's own first-ask id, so an unrelated `endAsk` could release a
                        //     brake whose question is still on a card.
                        //
                        // So an ask brake whose asker is alive-but-not-waiting is cleared the way every
                        // other stuck brake is: the human's Ctrl+Alt+R, or a later process's orphan
                        // sweep once that pid is really gone. A frozen machine the human can free is
                        // strictly better than a guard that deletes a brake it has no right to touch.
                        // (See blocker1-adopted-brake.md — the first fix and its retraction.)
                        if (why.Length > 240) why = why.Substring(0, 240);
                        if (!_engaged)
                        {
                            _why = why.Length > 0 ? why : "emergency stop engaged in another process";
                            _engaged = true;
                            _stopped = true;         // THE FACT: always adopted, whoever wrote it
                            // THE BRAKE IS A STATE CHANGE: the audit log must carry it. `Exit` got this
                            // record on 2026-09-13 for exactly the reason below, and `Engage` never did —
                            // so a stop was reconstructable only from a STOP file that the human's own
                            // Ctrl+Alt+R DELETES, i.e. a phantom stop and a real one left the same trace:
                            // none. `source`/`evidence` are copied from Exit's shape so the one record a
                            // human re-reads after an incident states the witness, not a verdict.
                            Program.AuditRecord("ENGAGE-ADOPTED",
                                "stop adopted from the STOP file written by another process; why=" + _why +
                                "; cycleLit=" + (CycleLit ? 1 : 0) + "; exited=" + (_exited ? 1 : 0));
                            // THE SIGNAL: only for a live cycle that has not been exited. This path
                            // used to check NEITHER, so a stale STOP file — a crashed one-shot
                            // worker, a leftover script, our own deploy probe — re-lit the red
                            // border on a session the human had already ended. That was the one
                            // true "红框复生", and R2 exists precisely to forbid it.
                            // R2, UNCHANGED IN SCOPE (2026-09-13): the red is for a stop that lands on a
                            // LIVE cycle. Showing it whenever a STOP file exists would paint a red border
                            // for a bare worker start — a health probe, a deploy check, no computer use
                            // at all — which is the old "red with nothing running" lie, and the cycle is
                            // supposed to open on the FIRST REAL USE. A cold start that inherited a STOP
                            // is therefore silent here on purpose: the first signed call lights the cycle,
                            // and TryLightCycle paints the ordinary PAUSE red because the brake stands.
                            bool showRed = !_exited && CycleLit;
                            if (showRed)
                            {
                                SceneControl.Reset();
                try { Glow.Kill(); } catch { }
                                try { Glow.Stopped(true); } catch { }
                                try { Glow.Reveal(); } catch { }
                            }
                            ReleaseStuck();
                            // ... and the announcement is tied to the same fact: an inherited stop, or a
                            // stop adopted outside a cycle, is never dressed up as a key press that just
                            // happened.
                            if (showRed) Notify("panic", _why);
                        }
                    }
                    else if (_engaged)
                    {
                        Clear();                                     // a human re-armed elsewhere
                    }
                }
                catch { }
            }
        }

        public static void Init()
        {
            SyncFromFile();     // a previous process may already have hit the brake
            if (_thread != null) return;
            lock (typeof(Panic))
            {
                if (_thread != null) return;
                _thread = new Thread(HookThread);
                _thread.IsBackground = true;
                _thread.Name = "dsh-panic-hook";
                _thread.Start();
                // ...plus an independent watcher, so a missed keydown can never leave the machine
                // stopped with no discoverable way back.
                Thread poll = new Thread(PollThread);
                poll.IsBackground = true;
                poll.Name = "dsh-panic-poll";
                poll.Start();
            }
        }

        static void HookThread()
        {
            try
            {
                _proc = HookCallback;
                IntPtr hmod = Native.GetModuleHandle(null);
                _hook = Native.SetWindowsHookEx(Native.WH_KEYBOARD_LL, _proc, hmod, 0);
                int keyboardError = _hook == IntPtr.Zero ? Marshal.GetLastWin32Error() : 0;
                // Same thread, same message loop: a second low-level hook for the wheel.
                _mouseProc = MouseHookCallback;
                _mouseHook = Native.SetWindowsHookEx(Native.WH_MOUSE_LL, _mouseProc, hmod, 0);
                int mouseError = _mouseHook == IntPtr.Zero ? Marshal.GetLastWin32Error() : 0;
                Program.ForegroundGuard.Install();
                _hooksReady = _hook != IntPtr.Zero && _mouseHook != IntPtr.Zero;
                _hooksInitialized.Set();
                if (!_hooksReady) Program.AuditRecord("CONTROL-HOOK-ERROR", "keyboard=" + keyboardError + "; mouse=" + mouseError);
                Native.NativeMsg msg;
                while (Native.GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
                {
                    Native.TranslateMessage(ref msg);
                    Native.DispatchMessage(ref msg);
                }
            }
            catch (Exception ex) { Program.AuditRecord("CONTROL-HOOK-ERROR", ex.GetType().Name); }
            finally { Program.ForegroundGuard.Remove(); _hooksReady = false; _hooksInitialized.Set(); }
        }

        public static void RequireControlHooks()
        {
            if (!_hooksInitialized.WaitOne(1500) || !_hooksReady)
            {
                var error = new Exception("CONTROL_HOOK_UNAVAILABLE: physical input monitoring did not start or has stopped; no input was dispatched.");
                error.Data["code"] = "CONTROL_HOOK_UNAVAILABLE";
                error.Data["outcome"] = "not-dispatched";
                throw error;
            }
        }

        // Hook callbacks only record ownership and enqueue control work. Serial execution
        // preserves Ctrl+Esc / resume / exit ordering without blocking the OS hook on I/O.
        static int _pendingPauses, _pendingExits;
        public static bool PauseRequested { get { return Volatile.Read(ref _pendingPauses) > 0; } }
        public static bool ExitRequested { get { return Volatile.Read(ref _pendingExits) > 0; } }
        public static bool FinishOneShotControls()
        {
            if (!PauseRequested && !ExitRequested) return true;
            // A one-shot process must give the recognised chord a chance to persist
            // STOP/EXITED before Main returns and its background threads disappear.
            return SpinWait.SpinUntil(delegate { return !PauseRequested && !ExitRequested; }, 5000);
        }
        static readonly ConcurrentQueue<Action> ControlQueue = new ConcurrentQueue<Action>();
        static int _controlWorkQueued;
        internal static void QueueControl(Action action)
        {
            ControlQueue.Enqueue(action);
            if (Interlocked.CompareExchange(ref _controlWorkQueued, 1, 0) != 0) return;
            ThreadPool.QueueUserWorkItem(delegate {
                do {
                    Action next;
                    while (ControlQueue.TryDequeue(out next)) { try { next(); } catch { } }
                    Interlocked.Exchange(ref _controlWorkQueued, 0);
                } while (!ControlQueue.IsEmpty && Interlocked.CompareExchange(ref _controlWorkQueued, 1, 0) == 0);
            });
        }
        static void QueueDesktopControl(Action action, Action finished = null)
        {
            QueueControl(delegate {
                // Serialize with graceful release: a queued physical hotkey may not
                // reopen a completed cycle or steer an exit into its continuing chat.
                try
                {
                    lock (SyncLock)
                    {
                        if (!ControlListenersEnabled || !Program.TryClaimDesktop("physical control"))
                        { Program.AuditRecord("CONTROL-SKIPPED", ControlListenersEnabled ? "desktop owned by another worker" : "cycle released"); return; }
                        try { action(); }
                        finally { if (!CycleLit) Program.ReleaseDesktopOwnership(); }
                    }
                }
                catch (Exception ex) { Program.AuditRecord("CONTROL-ERROR", ex.GetType().Name); }
                finally { if (finished != null) finished(); }
            });
        }

        static void QueueExit(Action exit)
        {
            Interlocked.Increment(ref _pendingExits);
            QueueDesktopControl(exit, delegate { Interlocked.Decrement(ref _pendingExits); });
        }
        public static string ControlHotkey(uint vk, bool down, bool human, bool ctrl, bool alt, bool shift, bool win, bool live)
        {
            if (!down || !human) return "";
            if (vk == Native.VK_ESCAPE && ctrl && !alt && !shift && !win && live) return "pause";
            if (ctrl && alt && vk == Native.VK_Q) return "exit";
            if (ctrl && alt && vk == Native.VK_R) return "resume";
            return "";
        }
        static bool _suppressPauseEsc;
        static readonly PointerHandoffTolerance PointerMotion = new PointerHandoffTolerance();
        public static bool PhysicalEvent(IntPtr extra, uint flags, uint injectedMask)
        { return extra != OwnMagic && (flags & injectedMask) == 0; }

        static IntPtr MouseHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            try
            {
                if (nCode >= 0)
                {
                    var m = (Native.MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.MSLLHOOKSTRUCT));
                    if (m.dwExtraInfo != OwnMagic) Interlocked.Increment(ref _externalInput);
                    bool physical = PhysicalEvent(m.dwExtraInfo, m.flags, 3);
                    int message = wParam.ToInt32();
                    if (!physical) {
                        Interlocked.Exchange(ref _lastInjectedInputAt, HumanClock.ElapsedMilliseconds);
                        int injectedKey = message == 0x201 || message == 0x202 ? 1 : message == 0x204 || message == 0x205 ? 2 :
                            message == 0x207 || message == 0x208 ? 4 : message == 0x20B || message == 0x20C ? (((m.mouseData >> 16) & 0xFFFF) == 1 ? 5 : 6) : 0;
                        if (injectedKey != 0) Handoff.NoteInjected(injectedKey);
                    }
                    // Significant idle motion invalidates observations, but does not yield.
                    bool movement = message == 0x200 && PointerMotion.Record(m.pt.X, m.pt.Y, physical,
                        true, Handoff.Active, HumanClock.ElapsedMilliseconds);
                    if (physical)
                    {
                        int key = 0;
                        bool down = false, up = false, activity = true, deliberate = false;
                        switch (message)
                        {
                            case 0x200: activity = movement; deliberate = movement; break;
                            case 0x201: key = 1; down = true; break;
                            case 0x202: key = 1; up = true; break;
                            case 0x204: key = 2; down = true; break;
                            case 0x205: key = 2; up = true; break;
                            case 0x207: key = 4; down = true; break;
                            case 0x208: key = 4; up = true; break;
                            case 0x20B: key = ((m.mouseData >> 16) & 0xFFFF) == 1 ? 5 : 6; down = true; break;
                            case 0x20C: key = ((m.mouseData >> 16) & 0xFFFF) == 1 ? 5 : 6; up = true; break;
                            case 0x20A: case 0x20E: activity = unchecked((short)(m.mouseData >> 16)) != 0; break;
                            default: activity = false; break;
                        }
                        if (activity) RecordHumanInput(key, down, up, deliberate);
                    }
                }
            }
            catch { }
            return Native.CallNextHookEx(_mouseHook, nCode, wParam, lParam);
        }

        static IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            try
            {
                if (nCode >= 0)
                {
                    int m = wParam.ToInt32();
                    var k = (Native.KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.KBDLLHOOKSTRUCT));
                    if (k.dwExtraInfo != OwnMagic) Interlocked.Increment(ref _externalInput);
                    bool down = m == Native.WM_KEYDOWN_ || m == Native.WM_SYSKEYDOWN_;
                    bool up = m == Native.WM_KEYUP_ || m == Native.WM_SYSKEYUP_;
                    bool human = ClassifyAndTrackKey(k.vkCode, down, up, k.dwExtraInfo, k.flags);
                    if (!human && (down || up)) {
                        Interlocked.Exchange(ref _lastInjectedInputAt, HumanClock.ElapsedMilliseconds);
                        Handoff.NoteInjected((int)k.vkCode);
                    }
                    if (human && (down || up))
                    {
                        RecordHumanInput((int)k.vkCode, down, up);
                        if (k.vkCode == Native.VK_ESCAPE && _suppressPauseEsc)
                        { if (up) _suppressPauseEsc = false; return new IntPtr(1); }
                        bool ctrl = _humanCtrl && (Native.GetAsyncKeyState(Native.VK_CONTROL) & 0x8000) != 0;
                        bool alt = _humanAlt && (Native.GetAsyncKeyState(Native.VK_MENU) & 0x8000) != 0;
                        string hotkey = ControlListenersEnabled ? ControlHotkey(k.vkCode, down, human, ctrl, alt,
                            Handoff.Held(0x10), Handoff.Held(0x5B) || Handoff.Held(0x5C), CycleLit && !_exited) : "";
                        if (hotkey == "pause")
                        {
                            _suppressPauseEsc = true;
                            // The hook marks ownership immediately; do not perform SendInput or
                            // filesystem work on this OS hook thread.
                            var evidence = ChordEvidence(k, ctrl, alt);
                            Interlocked.Increment(ref _pendingPauses);
                            QueueDesktopControl(delegate { Engage("Ctrl+Esc chord detected", false, "hook", evidence()); },
                                delegate { Interlocked.Decrement(ref _pendingPauses); });
                            return new IntPtr(1); // Ctrl+Esc must not also open the Windows Start menu.
                        }
                        if (hotkey == "exit")
                        {
                            var evidence = ChordEvidence(k, ctrl, alt);
                            QueueExit(delegate { Exit("Ctrl+Alt+Q chord detected", "hook", evidence()); });
                        }
                        else if (hotkey == "resume")
                            QueueDesktopControl(delegate { Clear(); });
                    }
                }
            }
            catch { }
            return Native.CallNextHookEx(_hook, nCode, wParam, lParam);
        }

        public static void Exit(string why) { Exit(why, "unknown", ""); }

        /// `why` is a MEASUREMENT sentence, not a verdict about the human: the detectors say what
        /// they saw ("Ctrl+Alt+Q chord"), never who meant it. `source` names the witness and
        /// `evidence` carries the raw fields, so the next incident is a log line, not a debate.
        public static void Exit(string why, string source, string evidence)
        {
            // IDEMPOTENT and ATOMIC: the low-level hook AND the 40 ms polling fallback both see
            // Ctrl+Alt+Q, so without the guard every press emitted the exit TWICE — and the human's
            // chat filled with paired "computer-use exited" cards (their screenshot of the storm was
            // the proof). The guard, the flag and the RECORD WRITE now happen inside the same lock as
            // AgentCalling(), which is what makes "the cycle opener cannot clear a record that is
            // newer than the one it saw" a real ordering instead of a hope: a `resume` carrying the
            // old record's text either runs entirely before this write (and then the write stands) or
            // entirely after it (and then it finds text that does not match and refuses).
            lock (SyncLock)
            {
                if (_exited) return;
                _exited = true;              // final: no border and no monitors until the agent drives
                _exitSource = source == null ? "unknown" : source;
                _exitAt = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss");
                _exitEvidence = evidence == null ? "" : evidence;
                _why = why;
                try { File.WriteAllText(ExitMarkerPath(), ExitRecordText(why), new UTF8Encoding(false)); } catch { }
            }
            // EVERY visual flag, not just the stop one. _askMode is what the render loop reads
            // FIRST, so leaving it set painted the fast-breathing red border back on the frame after
            // Kill() hid it — a red box that could never be turned off, which is the
            // "Ctrl+Alt+Q 之后不该再亮起" rule broken by omission. (The render loop now DERIVES the
            // light from _exited as well, so this is belt and braces rather than the only guard.)
            ApplyExitTeardown();
            // CLEANUP ON EXIT (mid-action stop bug, 2026-09-13): the teardown never released held
            // input, so a Ctrl+Alt+Q landing in the middle of a drag left the left button DOWN for
            // whatever the human did next. Outside the lock, and deliberately not through
            // SendInputChecked (which now refuses after an exit): releasing what is stuck is exactly
            // the cleanup that must still be allowed.
            ReleaseStuck();
            Program.ReleaseDesktopOwnership();
            Program.AuditRecord("EXIT", _exitSource + "\t" + why + "\t" + _exitEvidence);
            Notify("exit", ExitSummary());
        }

        /// The chord as it was SEEN: the fields someone can re-check, including whose Ctrl/Alt the
        /// hook recorded and which window was in front. Deliberately verbose — this line is the
        /// difference between "the human pressed it" and "we cannot know who pressed it".
        static Func<string> ChordEvidence(Native.KBDLLHOOKSTRUCT k, bool ctrl, bool alt)
        {
            StringBuilder sb = new StringBuilder();
            sb.Append("vk=0x").Append(k.vkCode.ToString("X2"));
            sb.Append(" extra=0x").Append(unchecked((ulong)k.dwExtraInfo.ToInt64()).ToString("X"));
            sb.Append(" trackedCtrl=").Append(_humanCtrl ? "1" : "0");
            sb.Append(" trackedAlt=").Append(_humanAlt ? "1" : "0");
            sb.Append(" asyncCtrl=").Append(ctrl ? "1" : "0");
            sb.Append(" asyncAlt=").Append(alt ? "1" : "0");
            // WHOSE KEY WAS IT (D): 1 = the OS marked it LLKHF_INJECTED, i.e. some program sent it
            // rather than a hand on this keyboard. Recorded on every chord so nobody has to guess
            // later whether "the human pressed it" was ever measurable — and note that OURSELVES
            // (extra=OUR_MAGIC) is a different, stronger answer than "some injector".
            sb.Append(" injected=").Append((k.flags & Native.LLKHF_INJECTED) != 0 ? "1" : "0");
            IntPtr fg = Native.GetForegroundWindow();
            uint fgPid;
            Native.GetWindowThreadProcessId(fg, out fgPid);
            sb.Append(" fgPid=").Append(fgPid);
            // Capture the foreground identity on the hook thread. Enrich it on the
            // control queue without sending a message to our own overlay window.
            return delegate
            {
                try
                {
                    using (var proc = Process.GetProcessById((int)fgPid)) sb.Append(" fg=").Append(proc.ProcessName);
                    uint currentPid;
                    Native.GetWindowThreadProcessId(fg, out currentPid);
                    StringBuilder t = new StringBuilder(256);
                    if (currentPid == fgPid && fgPid != CurrentPid && Native.GetWindowText(fg, t, 256) > 0)
                    {
                        string title = t.ToString();
                        if (title.Length > 60) title = title.Substring(0, 60);
                        sb.Append(" fgTitle=\"").Append(title.Replace("\t", " ")).Append('"');
                    }
                }
                catch { }
                return sb.ToString();
            };
        }

        /// Polling fallback for the human's combos.
        ///
        /// The low-level hook is the primary path, but it only reports what Windows hands it: a
        /// missed keydown would otherwise have no fallback. Poll the press bits as an additional
        /// witness for Q/R while the hook has confirmed human-held modifiers.
        static void PollThread()
        {
            bool prevQ = false, prevR = false;
            int warm = 0;
            while (true)
            {
                Thread.Sleep(40);
                try
                {
                    // This fallback exists for a MISSED keydown, and that is all it may ever do.
                    // It cannot see dwExtraInfo or LLKHF_INJECTED, so it must not be allowed to decide
                    // WHOSE chord this is: the modifier half comes from the hook's own track (real
                    // keydowns only, D), the agent must have been quiet for a moment (our own injected
                    // Q must never read as the human's), and the OS "pressed since last query" bits are
                    // drained on start-up, because those bits survive from BEFORE this thread existed
                    // and a fresh process used to inherit a stale Q as a live chord.
                    //
                    // THE ASYNC STATE IS MEASURED HERE, NOT ASSUMED (D, 2026-09-13). The evidence line
                    // used to be built with ChordEvidence(kk, true, true): it *claimed* "asyncCtrl=1
                    // asyncAlt=1" without ever asking, which made the one record a human re-reads
                    // after a false exit state a confirmation that had never happened. And a stale
                    // hook track (a key-up the hook never saw) could then fire a chord nobody pressed:
                    // the async state is the arbiter of "is the key still down", so it is both checked
                    // and reported.
                    bool asyncCtrl = (Native.GetAsyncKeyState(Native.VK_CONTROL) & 0x8000) != 0;
                    bool asyncAlt = (Native.GetAsyncKeyState(Native.VK_MENU) & 0x8000) != 0;
                    ReconcileModifiers(asyncCtrl, asyncAlt);
                    bool q = (Native.GetAsyncKeyState(Native.VK_Q) & 1) != 0;
                    bool r = (Native.GetAsyncKeyState(Native.VK_R) & 1) != 0;
                    bool agentQuiet = _agentActAt == 0 || unchecked(Environment.TickCount - _agentActAt) > 400;
                    if (warm < 3) warm++;
                    else if (ControlListenersEnabled && _humanCtrl && _humanAlt && asyncCtrl && asyncAlt && agentQuiet)
                    {
                        // R FIRST: Ctrl+Alt+R is the human's explicit re-arm, and a stale Q bit must
                        // never beat it — pressing the key that brings computer use BACK used to be
                        // able to END it instead.
                        if (r && !prevR) QueueDesktopControl(delegate { Clear(); });
                        else if (q && !prevQ)
                        {
                            Native.KBDLLHOOKSTRUCT kk = new Native.KBDLLHOOKSTRUCT();
                            kk.vkCode = Native.VK_Q;
                            var evidence = ChordEvidence(kk, asyncCtrl, asyncAlt);
                            QueueExit(delegate { Exit("Ctrl+Alt+Q chord detected", "poll",
                                "q-latch + hook-tracked modifiers + measured async key state; " + evidence()); });
                        }
                    }
                    prevQ = q; prevR = r;
                    MonitorHuman();
                }
                catch { /* the brake must never take the worker down */ }
            }
        }

        // ---------- human-presence monitor: a hand on the mouse ----------
        //
        // Physical activity yields visibly. Automatic handoff is independent of the
        // durable manual brake and never creates a STOP record.
        static int _agentActAt;
        static volatile bool _armed = false;
        static volatile bool _controlsReleased = true;
        public static bool ControlListenersEnabled { get { return !_controlsReleased; } }
        public static volatile bool CycleLit;
        public static bool Armed { get { return _armed; } }
        public static bool Exited { get { return _exited; } }
        static readonly Stopwatch HumanClock = Stopwatch.StartNew();
        static long _lastInjectedInputAt;
        static readonly HumanInputState Handoff = new HumanInputState();
        static readonly object HandoffPublishLock = new object();
        static string _publishedHandoff = "idle";
        static long _physicalInputEpoch, _publishedInputEpoch;
        static int _handoffWorkQueued;
        public static bool HumanActive { get { return Handoff.Active; } }
        public static long HumanRevision { get { return Handoff.Revision; } }
        public static bool HumanHolds(int vk) { return Handoff.Held(vk); }
        public static long InputEpoch { get { return Interlocked.Read(ref _physicalInputEpoch); } }
        public static int InputGapRemaining(bool activation)
        { return Handoff.QuietRemaining(HumanClock.ElapsedMilliseconds, activation); }
        public static object CooperationState()
        {
            var state = (Dictionary<string, object>)Handoff.Snapshot(HumanClock.ElapsedMilliseconds);
            state["inputEpoch"] = InputEpoch; state["mouseTolerancePx"] = PointerHandoffTolerance.DistancePx;
            state["workerGeneration"] = Program.WorkerGeneration;
            return state;
        }
        static void ResetMonitorRun() { /* Manual recovery must not erase physical input history. */ }
        // ---------- secure-desktop (UAC / lock screen) dispatch gate, human request 2026-11-04 ----------
        static readonly SecureDesktopWatch SecureWatch = new SecureDesktopWatch();
        public static bool SecureDesktopActive { get { return SecureWatch.Active; } }
        static bool InputDesktopReachable()
        {
            IntPtr desktop = Native.OpenInputDesktop(0, false, 0x0001);   // DESKTOP_READOBJECT
            if (desktop != IntPtr.Zero) { Native.CloseDesktop(desktop); return true; }
            return false;
        }
        static bool OnNormalInputDesktop()
        {
            // Async state may fail when the caller lacks desktop hook access.
            IntPtr desktop = Native.OpenInputDesktop(0, false, 0x0001 | 0x0008);
            if (desktop == IntPtr.Zero) return false;
            try {
                var current = new StringBuilder(256); var input = new StringBuilder(256); int needed;
                return Native.GetUserObjectInformation(Native.GetThreadDesktop(Native.GetCurrentThreadId()), 2, current, 512, out needed) &&
                    Native.GetUserObjectInformation(desktop, 2, input, 512, out needed) &&
                    String.Equals(current.ToString(), input.ToString(), StringComparison.OrdinalIgnoreCase);
            } finally { Native.CloseDesktop(desktop); }
        }
        /// Polled from the monitor thread. Audits and notifies TRANSITIONS only.
        static void PollSecureDesktop()
        {
            if (Program.IsolatedTest.Enabled) Program.IsolatedTest.PollDesktop();
            if (!SecureWatch.Observe(InputDesktopReachable())) return;
            bool active = SecureWatch.Active;
            Program.AuditRecord(active ? "SECURE-DESKTOP-ENGAGED" : "SECURE-DESKTOP-CLEARED",
                active
                    ? "input desktop unreachable (UAC prompt or lock screen); input dispatch paused until it returns"
                    : "input desktop reachable again; dispatch may continue");
            Notify("secure", active ? "active" : "cleared");
        }
        /// Input ops refuse to dispatch while the secure desktop stands: no injection can reach
        /// it anyway, and a clean refusal plus a notified human beats a blind timeout mid-cycle.
        public static void RequireNormalDesktop()
        {
            if (!SecureWatch.Active) return;
            var error = new Exception("SECURE_DESKTOP_ACTIVE: the Windows secure desktop (a UAC prompt or the lock screen) is up; no input was dispatched. Ask the human to answer the prompt; dispatch resumes automatically once the normal desktop returns.");
            error.Data["code"] = "SECURE_DESKTOP_ACTIVE";
            error.Data["outcome"] = "not-dispatched";
            throw error;
        }
        public static void Arm() { _armed = true; Handoff.Enable(CycleLit && !_exited, HumanClock.ElapsedMilliseconds); }
        public static void Disarm() { _armed = false; SceneControl.Reset(); Handoff.Enable(false, HumanClock.ElapsedMilliseconds); PublishHandoff(); }
        public static void AgentActed() { _agentActAt = Environment.TickCount; }
        public static void BeginActuation()
        {
            POINT point; if (Native.GetCursorPos(out point)) PointerMotion.Reset(point.X, point.Y);
            SceneControl.BeginActuation(); Glow.ActuationBegin();
            Handoff.SetActing(true, HumanClock.ElapsedMilliseconds);
        }
        public static void EndActuation() { SceneControl.EndActuation(); Glow.ActuationEnd(); }
        public static void UpdateInputProtection()
        { Handoff.SetActing(SceneControl.Acting || SceneControl.Holding, HumanClock.ElapsedMilliseconds); }
        static bool IsBareModifier(uint vk)
        {
            return vk == Native.VK_SHIFT || vk == Native.VK_CONTROL || vk == Native.VK_MENU ||
                   vk == 0xA0 || vk == 0xA1 || vk == 0xA2 || vk == 0xA3 ||
                   vk == 0xA4 || vk == 0xA5 || vk == 0x5B || vk == 0x5C;
        }
        public static void RecordHumanInput(int key, bool down, bool up) { RecordHumanInput(key, down, up, false); }
        public static void RecordHumanInput(int key, bool down, bool up, bool deliberate)
        {
            Interlocked.Increment(ref _physicalInputEpoch);
            long now = HumanClock.ElapsedMilliseconds;
            bool was = Handoff.Active;
            Handoff.Enable(_armed && CycleLit && !_exited, now);
            Handoff.Record(key, down, up, now, deliberate);
            if (!was && Handoff.Active && Interlocked.CompareExchange(ref _handoffWorkQueued, 1, 0) == 0)
                ThreadPool.QueueUserWorkItem(delegate {
                    try { Program.ReleaseOwnedInputs(); PublishHandoff(); }
                    finally { Interlocked.Exchange(ref _handoffWorkQueued, 0); }
                });
        }
        static void PublishHandoff()
        {
            lock (HandoffPublishLock)
            {
                string phase = Handoff.Phase;
                long epoch = InputEpoch;
                if (phase == _publishedHandoff && epoch == _publishedInputEpoch) return;
                bool changed = phase != _publishedHandoff;
                _publishedHandoff = phase;
                _publishedInputEpoch = epoch;
                if (!ControlListenersEnabled && !CycleLit && phase == "idle") return;
                if (phase != "idle") Glow.HumanYield();
                if (changed) {
                    var state = (Dictionary<string, object>)CooperationState();
                    Program.AuditRecord("HUMAN-HANDOFF", "phase=" + phase + "; revision=" + state["revision"] +
                        "; kind=" + state["lastKind"] + "; heldCount=" + state["heldCount"] +
                        "; quietRemainingMs=" + state["quietRemainingMs"] + "; inputEpoch=" + state["inputEpoch"]);
                }
                Notify("handoff", phase);
            }
        }
        static void MonitorHuman()
        {
            if (!ControlListenersEnabled) return;
            SyncExitedFromFile();
            PollSecureDesktop();
            long now = HumanClock.ElapsedMilliseconds;
            Handoff.Enable(_armed && CycleLit && !_exited, now);
            IntPtr sampleForeground = IntPtr.Zero;
            bool trusted = Handoff.HasHeld && CanReconcileHeld(_hooksReady, _thread != null && _thread.IsAlive, SecureDesktopActive,
                SceneControl.Acting, Glow.Injecting, now - Interlocked.Read(ref _lastInjectedInputAt), OnNormalInputDesktop()) &&
                Program.CanObserveAsyncKeys(out sampleForeground);
            bool swapped = Native.GetSystemMetrics(23) != 0; // SM_SWAPBUTTON
            int reconciled = Handoff.ReconcileReleased(delegate(int key) {
                bool down = HumanInputState.AsyncButtonMayBeDown(key, swapped,
                    delegate(int physical) { return (Native.GetAsyncKeyState(physical) & 0x8000) != 0; });
                // A foreground/desktop switch during the sample makes zero unknown,
                // never evidence of release. The next tick checks the new token.
                return down || Native.GetForegroundWindow() != sampleForeground || !OnNormalInputDesktop();
            }, trusted, now);
            if (reconciled > 0) Program.AuditRecord("HUMAN-RELEASE-RECONCILED", "count=" + reconciled + "; source=three-normal-desktop-async-up-samples; quietMs=" + HumanInputState.IdleMs);
            Handoff.Tick(now);
            if (Handoff.Active) Program.ReleaseOwnedInputs();
            PublishHandoff();
        }
        static bool CanReconcileHeld(bool hooksReady, bool hookAlive, bool secure, bool acting, bool injecting, long sinceInjected, bool inputDesktop)
        { return hooksReady && hookAlive && !secure && !acting && !injecting && sinceInjected >= 300 && inputDesktop; }

        static RecoveryPermit _temporary;
        static long _externalInput;
        public static string TemporaryPauseId { get { lock (SyncLock) { return _temporary == null ? "" : _temporary.Id; } } }
        public static string EventPauseId(string kind)
        {
            // Handoff events are serialized under HandoffPublishLock. Lifecycle
            // transitions take SyncLock then publish, so their notification must
            // not take SyncLock in the reverse order. These two observation events
            // neither own nor consume temporary-pause credentials.
            return kind == "handoff" || kind == "secure" ? "" : TemporaryPauseId;
        }
        public static void ObserveTemporary(string id)
        {
            lock (SyncLock) { if (_temporary != null && _temporary.Id == id) _temporary.Observed = true; }
        }
        public static object RecoverTemporary(string id)
        {
            SyncExitedFromFile(); SyncFromFile();
            lock (SyncLock)
            {
                if (_temporary == null) return Program.Dict("recovered", false, "reason", "only an explicit agent temporary pause can be recovered");
                IntPtr target = new IntPtr(_temporary.Target);
                IntPtr foreground = Native.GetForegroundWindow();
                uint pid; Native.GetWindowThreadProcessId(foreground, out pid);
                string problem = _temporary.Problem(id, CycleLit, _exited, _stopped,
                    Interlocked.Read(ref _externalInput), Native.LastInputTick(), Native.IsWindow(target), foreground.ToInt64(), pid);
                if (problem != null) return Program.Dict("recovered", false, "reason", problem);
                string expected = _why + "\nsource=agent-temporary\npauseId=" + _temporary.Id;
                if (!OwnedStopRecord.TryRelease(StopPath, expected, out problem))
                    return Program.Dict("recovered", false, "reason", problem);
                _temporary = null; _stopStamp = -1;
                _engaged = false; _stopped = false; _why = "";
                try { Glow.Stopped(false); } catch { }
                ResetMonitorRun();
                Program.AuditRecord("RECOVER", "agent temporary pause released after checks; no human R event");
                return Program.Dict("recovered", true, "source", "agent-temporary");
            }
        }
        public static void Engage(string why) { Engage(why, false); }
        public static void Engage(string why, bool temporary) { Engage(why, temporary, "unknown", ""); }
        /// `source` names the WITNESS that fired the brake, `evidence` the raw measurement behind it.
        /// Both are audit-only (same shape as Exit's): the detectors say what they saw, never who
        /// meant it, and without them every stop in the log would read as an anonymous event.
        public static void Engage(string why, bool temporary, string source, string evidence)
        {
            SyncExitedFromFile();
            bool announce = false;
            // Same ordered boundary as TryLightCycle/ApplyExitTeardown: a Q landing on the hook thread
            // can no longer sit between "not exited" and "paint the red border".
            lock (SyncLock)
            {
                bool wasTemporary = _temporary != null;
                _temporary = null;           // every newer stop revokes an earlier recovery claim
                if (_exited) return;         // Ctrl+Alt+Q already ended this session: stay silent
                if (_engaged)
                {
                    if (wasTemporary)
                    {
                        _why = why; WriteStopFile(why); Notify("panic", why);
                        // A RE-ENGAGE CHANGES THE RECORD, so it gets its own line: otherwise the STOP
                        // file's sentence is replaced with no trace, and a later RELEASE prints a
                        // releasedWhy that no ENGAGE line ever introduced (defect D7).
                        Program.AuditRecord("ENGAGE-UPDATE",
                            "source=" + (source == null ? "unknown" : source) +
                            "; replaced=temporary-permit; cycleLit=" + (CycleLit ? 1 : 0) +
                            "; why=" + why + "; evidence=" + (evidence == null ? "" : evidence));
                    }
                    return;
                }
                // R1: NO RED WITHOUT A LIVE CYCLE. Nothing is running, so there is nothing to stop and
                // a red border would be the exact lie this rule outlaws. This also closes the class of
                // "phantom brake" bugs at the root: a stray panic() from anywhere — another session's
                // aborted turn, a leftover script — can no longer paint the screen red on its own.
                if (!CycleLit) return;
                _why = why;
                _engaged = true;
                _stopped = true;                 // session-level, not just "this one action is refused"
                WriteStopFile(why);              // persist it: EVERY process must obey, not just this one
                if (temporary)
                {
                    uint targetPid;
                    long target = Program.RecoveryTarget(out targetPid);
                    _temporary = new RecoveryPermit { Target = target, Pid = targetPid,
                        InputVersion = Interlocked.Read(ref _externalInput), InputTick = Native.LastInputTick() };
                    WriteStopFile(why + "\nsource=agent-temporary\npauseId=" + _temporary.Id);
                }
                SceneControl.Reset();
                try { Glow.Kill(); } catch { }
                try { Glow.Stopped(true); } catch { }   // red border + red badge: unmistakable
                // THE BRAKE IS A STATE CHANGE, SO IT GETS A LINE (2026-09-14). This is the record the
                // "red frame appeared and nobody touched anything" report needs: the STOP file carries
                // the sentence, but Ctrl+Alt+R DELETES that file, so before this line every stop was
                // unattributable after the fact and a false positive was indistinguishable from a real
                // human hand. `source` is the witness ("hook" | "poll" | "monitor" | "agent" | "file"),
                // and `evidence` is the raw measurement — never a claim about who meant it.
                //
                // `engagedBy` is a LITERAL, not a read of `announce`: this line runs one statement
                // before `announce = true`, so interpolating it printed "already-engaged" on every
                // single ENGAGE record — a field that was structurally incapable of being right
                // (defect D6, found by review). Reaching here means THIS call engaged the brake.
                Program.AuditRecord("ENGAGE", "source=" + (source == null ? "unknown" : source) +
                    "; temporary=" + (temporary ? 1 : 0) + "; cycleLit=" + (CycleLit ? 1 : 0) +
                    "; engagedBy=this-process" +
                    "; why=" + why + "; evidence=" + (evidence == null ? "" : evidence));
                announce = true;
            }
            ReleaseStuck();                      // outside the lock: SendInput can block on a hung app
            if (announce) Notify("panic", why);
        }

        /// **The agent asks** — the same brake, a different reason, and a different announcement.
        ///
        /// It writes the STOP file like any stop (every process must obey), but it does NOT emit
        /// the "panic" event: that event tells the AGENT to wrap up, and the agent is the one
        /// asking. The "ask" event carries the QUESTION instead, so the plugin can put it in front
        /// of the human.
        ///
        /// Every ask carries an ID (F2, 2026-09-13): the window can end LATE, and a late ending must
        /// not touch a machine that a newer state — above all Ctrl+Alt+Q — now owns.
        public static void EngageAsk(string why)
        {
            SyncExitedFromFile();
            bool announce = false;
            lock (SyncLock)
            {
                _temporary = null;
                if (_exited) return;
                if (_engaged) return;            // already stopped for another reason: the stop wins
                // Same rule as the brake, R1: NO RED WITHOUT A LIVE CYCLE — an ask IS a red border, and
                // a question asked outside a computer-use cycle asks the human to answer something that
                // no cycle is waiting on. (It also reported "stopped: true" while stopping nothing.)
                if (!CycleLit) return;
                _why = why;
                _engaged = true;
                _stopped = true;
                _askId = ++_askSeq;              // this ask owns the countdown from here on
                // THE RECORD NAMES ITS ASKER (merge-design.md §4, item 3; precedent: the
                // `source=agent-temporary\npauseId=` record written by Engage() above). The
                // question stays the FIRST line — that is what a human reads — and the two markers
                // are what let the NEXT process sweep this brake instead of adopting it when the
                // asker died without releasing (host crash, worker kill, power cut).
                WriteStopFile(why + "\nsource=agent-ask\naskPid=" + Process.GetCurrentProcess().Id);
                _askStopStamp = _stopStamp;      // ... and it owns exactly THIS stop file
                // AN ASK IS A BRAKE TOO, so it must appear in the same log: without this line the
                // STOP file could be written, deleted by Ctrl+Alt+R, and leave a RELEASE whose
                // releasedWhy refers to a stop that was never introduced by an ENGAGE (defect D7).
                Program.AuditRecord("ENGAGE-ASK", "source=agent" +
                    "; askPid=" + Process.GetCurrentProcess().Id +
                    "; cycleLit=" + (CycleLit ? 1 : 0) + "; why=" + why);
                SceneControl.Reset();
                try { Glow.Kill(); } catch { }
                try { Glow.Ask(true); } catch { }        // fast-breathing RED, not the steady stop
                announce = true;
            }
            ReleaseStuck();                      // outside the lock: SendInput can block on a hung app
            if (announce) Notify("ask", why);
        }

        /// **The question is over — end it, exactly once, through exactly one method.**
        ///
        /// This is `AskSettled` and `AskExpired` FOLDED INTO ONE (merge-design.md §2.3, §5.1 item 4):
        /// the two used to be chosen by the worker from its own clock and its own input sampler, and
        /// the worker no longer judges anything — the answer, the dismissal, the abort and the
        /// deadline all arrive here from the client UI on the plugin side.
        ///
        /// `keepPause` is the HUMAN's decision, not a derivation from HOW the call ended: under D3
        /// the card offers "① 让你停" and "② 放你走" as ordinary options, so a submitted answer is
        /// NOT automatically a pause — it is a pause only when they clicked ①. Every other ending
        /// (②, a typed custom answer, a card dismissal, an aborted turn, the tool deadline, the
        /// answer channel throwing) releases the brake: an unanswered brake would freeze the machine
        /// while the human watches. `via` is carried into the audit log and decides nothing.
        ///
        /// ID-CHECKED and EXIT-CHECKED (F2). A stale ending must not unwind a newer ask, and an
        /// exit — Ctrl+Alt+Q, or an exit the agent requested — owns the machine and the screen, so
        /// this touches neither the lights nor the stop file.
        public static void EndAsk(int id, bool keepPause, string via)
        {
            // A REFUSAL MUST BE DIAGNOSABLE. This used to return silently, so the plugin's retry saw
            // only "no release" with nothing in the audit to explain it — and a refusal-by-RETURN never
            // rejects, so the core's one retry never even ran (audit finding 2, 2026-09-15). The two
            // refusals below already name themselves (ASK-RELEASE-FOREIGN-STOP / -STOP-LOCKED); this one
            // must too, so the next reader is not left guessing which of the three fired.
            if (id != _askId)
            {
                Program.AuditRecord("ASK-RELEASE-STALE-ID",
                    "via=" + (via == null ? "" : via) + "; endAsk carried askId=" + id + " but this process's " +
                    "owning ask is " + _askId + " (0 = it never raised or adopted one); the brake, if any, was " +
                    "NOT released by this call");
                return;                      // a NEWER ask owns the brake now: not ours to end
            }
            SyncExitedFromFile();
            string v = via == null ? "" : via;
            lock (SyncLock)
            {
                if (_exited) return;         // the exit owns the machine and the screen
                if (keepPause)
                {
                    // ① THE HUMAN SAID STOP: the drop of the fast-breathing cursor is all this
                    // branch does. The STOP file stays, `_engaged`/`_stopped` stay, and the steady
                    // red of an ordinary pause takes over — the human owns it, and only their
                    // Ctrl+Alt+R hands it back.
                    try { Glow.Ask(false); } catch { }
                    try { Glow.Stopped(true); } catch { }
                    Program.AuditRecord("ASK-RELEASE",
                        "via=" + v + "; keptPause=1; the human chose the pause, so the brake stands " +
                        "until Ctrl+Alt+R; stopped=" + (_stopped ? 1 : 0) + "; cycleLit=" + (CycleLit ? 1 : 0) +
                        "; why=" + _why);
                    return;
                }
                if (!_engaged || !_stopped) return;   // a newer state already changed the brake
                // OWNERSHIP OF THE BRAKE (native finding, 2026-09-13). This ask may release only the
                // STOP it wrote. A newer STOP planted while the question was open — another process's
                // stop, a stop raised by hand — is somebody else's brake, and deleting it here would
                // hand back a machine that nobody handed back (measured: an ask plus a STOP written
                // 300 ms in → the expiry deleted it and reported "the machine is YOURS AGAIN").
                if (CurrentStopStamp() != _askStopStamp)
                {
                    // The ASK's own cue must end anyway: a fast-breathing border whose title promises
                    // a decision that has already been made is the same class of lie we are removing.
                    // The machine IS stopped — by somebody else — so show the ordinary steady stop and
                    // say so in the audit log; release nothing.
                    try { Glow.Ask(false); } catch { }
                    try { Glow.Stopped(true); } catch { }
                    Program.AuditRecord("ASK-RELEASE-FOREIGN-STOP",
                        "via=" + v + "; the ask did not release a newer STOP (the brake changed hands while " +
                        "the question was open): " + _why);
                    return;
                }
                // OUR OWN BRAKE, BUT IT WILL NOT COME OFF (2026-09-13, real FileShare.Read lock): the
                // question still ends — as an ORDINARY PAUSE. `_engaged`/`_stopped` stay true, the
                // steady red replaces the fast-breathing ask cue, and the reply is derived from the
                // state machine, so it can no longer say "the machine is YOURS AGAIN" while the STOP
                // is still on disk.
                if (!DeleteStopFile())
                {
                    try { Glow.Ask(false); } catch { }
                    try { Glow.Stopped(true); } catch { }
                    Program.AuditRecord("ASK-RELEASE-STOP-LOCKED",
                        "via=" + v + "; the ask brake could not be released: " + LastStopError + " — the pause stands");
                    return;
                }
                _engaged = false;
                _stopped = false;
                // The released sentence has to be captured BEFORE `_why` is cleared — the audit pair
                // is only reconstructable if the RELEASE line quotes the stop it closed (D7).
                string releasedWhy = FirstLine(_why);
                _why = "";
                DeleteStopFile();
                try { Glow.Ask(false); } catch { }
                try { Glow.Stopped(false); } catch { }
                ResetMonitorRun();           // stale travel must not brake the moment we resume
                // THE PAIR IS CLOSED IN THE LOG TOO. `ENGAGE-ASK` without a matching `ASK-RELEASE`
                // is the one-line health check for this whole design (merge-design.md §8.6), so the
                // release states what ended it and that the brake really is gone.
                Program.AuditRecord("ASK-RELEASE",
                    "via=" + v + "; released=1; stopped=0; cycleLit=" + (CycleLit ? 1 : 0) +
                    "; releasedWhy=" + releasedWhy);
            }
        }

        /// Push the state change OUT of the request/response loop.
        ///
        /// 2026-09-13: the brake used to be invisible until the agent happened to make its next
        /// call — if the human hit ESC while the model was thinking, the model kept believing it
        /// was driving the machine, and only learned otherwise on the human's NEXT message. The
        /// worker now writes an unsolicited NDJSON event the instant the brake changes, which the
        /// Node layer turns into a session-visible notice (see computer-use-core's `panic` event).
        /// Three kinds of state change, three distinct events: `panic` (ESC — abort, machine stays
        /// stopped), `resume` (Ctrl+Alt+R), `exit` (Ctrl+Alt+Q — the session is over).
        public static Action<string, string> Changed;
        // One-shot mode (`worker.exe --op X`) has exactly ONE line of stdout: the response. An
        // unsolicited event written there would land in the middle of a machine-read answer, so
        // events are resident-only BY CONSTRUCTION rather than by luck.
        static volatile bool _quiet = false;
        public static void SetQuiet(bool on) { _quiet = on; }

        static void Notify(string kind, string why)
        {
            if (_quiet) return;
            try { Action<string, string> cb = Changed; if (cb != null) cb(kind, why); } catch { }
        }

        // Emergency stop ends the SESSION, not just the current action. While stopped every op
        // is refused except a tiny allowlist (health probe + the re-arm itself), so the agent
        // cannot quietly keep working after the human hit the brake.
        static volatile bool _stopped = false;
        public static bool Stopped { get { return _stopped; } }
        // ASK IDENTITY (F2): the ask window is time-boxed, so its ending always arrives LATE relative
        // to whatever may have happened meanwhile. Every ending carries the id of the ask that opened
        // it, and an ending for a stale id is refused instead of repainting the screen.
        static volatile int _askSeq = 0, _askId = 0;
        /// The id of the ask that currently owns the countdown; AskOp stamps it into every ending.
        public static int AskId { get { return _askId; } }
        /// The STOP file stamp THIS ask wrote. A different stamp at expiry means the brake changed
        /// hands while the question was open (another process wrote a newer stop, or someone deleted
        /// it) — and an ask may only release the brake IT raised (native finding, 2026-09-13).
        /// Not `volatile`: a long cannot be, and every read/write happens under SyncLock.
        static long _askStopStamp = 0;
        /// The STOP file's current write stamp, or 0 when there is none.
        static long CurrentStopStamp()
        {
            try { return File.Exists(StopPath) ? File.GetLastWriteTimeUtc(StopPath).Ticks : 0; }
            catch { return 0; }
        }
        static readonly HashSet<string> StopAllowlist = new HashSet<string> {
            "selftest", "cursor", "panic", "resume", "echoargs", "ping"
        };

        // The brake stops CONTROL, not OBSERVATION. Refusing to let the agent look at the screen
        // while stopped would only make it blind AND stopped — it could not even report why it is
        // stuck. Everything here reads; none of it drives anything.
        // Ops that actually DRIVE this machine — the ONLY ones allowed to clear an EXITED session.
        //
        // ALLOWLIST ON PURPOSE (2026-09-12). The old gate was a denylist, and a denylist drifts
        // silently: `probe` — the op our own deploy script runs to verify a fresh build — was never
        // on it, so every deploy deleted the EXITED marker and quietly re-opened a session the human
        // had ended with Ctrl+Alt+Q. Hours later the plugin's "an interrupted turn is a brake" rule
        // had a live session to brake and a red border appeared from nowhere. (Third time this shape
        // bit us: calm, then resume, then probe.) New ops are powerless here by default; if one
        // should re-open the session, it has to be said HERE, on purpose.
        public static readonly HashSet<string> DrivesMachineOps = new HashSet<string> {
            "click", "shiftClick", "move", "drag", "scroll", "select", "selectRange", "type", "key",
            "uiaAct", "windowOp", "activate", "clipWrite", "hover", "press", "marks", "ask", "exit",
            // "calibrate" drives too — it walks the pointer across the screen to prove pixel==click.
            // (selectRange / shiftClick / calibrate were found by build/test-op-classification.mjs on
            // its first run: three real dispatcher ops the hand-written list had simply missed.)
            "calibrate",
            // "launch" starts a process: the machine changes, so it may not re-open a session the
            // human ended (Ctrl+Alt+Q) and it must not answer while a brake is up.
            "launch",
            // "focusField" clicks a field: it drives the machine exactly like a click.
            "focusField",
            // A DSH action can follow this reservation. Both brake and exit must reject it.
            "cuaPrepare"
        };

        static readonly HashSet<string> ReadOnlyOps = new HashSet<string> {
            "selftest", "cursor", "panic", "resume", "recover", "echoargs", "ping", "screens",
            "windows", "windowBinding", "uia", "uiaFromPoint", "uiaFocused", "waitForIdle", "clipRead",
            "capture", "ocr", "ocrImage", "annotate", "waitStable", "waitChange", "focus", "frameSig", "probe",
            // diagnostics that must be able to ANSWER while a brake is up: they send no input and
            // light nothing, which is exactly when someone needs to inspect the release decision
            "keyClass", "stuckPlan",
            // THE TWO ASK OPS BELONG HERE (merge-design.md §2.1, §2.2, §5.1 item 8). `beginAsk`
            // RAISES the brake and `endAsk` DROPS it, so both must answer while a brake is up —
            // that is their entire job, and `CheckOp` (below) refuses anything that is not in this
            // set while stopped, which would make the ask unable to open and, far worse, unable to
            // release. Neither may re-open a Q-ended session either, which is what the OTHER set
            // means; so: read-only, beside keyClass/stuckPlan.
            "beginAsk", "endAsk"
        };

        public static void CheckOp(string op)
        {
            SyncFromFile();                  // another process may have hit the brake a moment ago
            // "exit" is the ONE driving op the brake must let through: the ask protocol hands the
            // decision back to the agent, and "stop the whole session" is one of its two answers.
            // Refusing it there would strand the human holding a stopped machine with an agent that
            // cannot even say Q. Still gated by the EXITED latch, and idempotent either way.
            // A DEAD CYCLE DRIVES NOTHING. Not even a one-shot `worker.exe --op click` from a
            // script: that process only ever consulted the BRAKE, so after Ctrl+Alt+Q (which clears
            // the brake and ends the session) it drove the machine anyway — the exact "所有相关进程
            // 都必须等下一轮拉起" rule broken by omission. Read-only stays open on purpose: the
            // diagnosis of a dead session must still work.
            if (_exited && op != null && DrivesMachineOps.Contains(op))
                // THE WORDING IS PART OF THE BUG (2026-09-13). This sentence used to read
                // "Ctrl+Alt+Q ended computer use for this session", with no time and no witness —
                // and an agent that read it in a BRAND-NEW session told the human "you pressed
                // Ctrl+Alt+Q" for a key press that had happened 4 minutes earlier, in another
                // session, possibly not by them at all. Say what is on the record, say when, and
                // say plainly that it is history rather than an event.
                throw new Exception("CYCLE-ENDED: no computer-use cycle is live on this machine — it ended at " +
                    (_exitAt.Length > 0 ? _exitAt : "an earlier time") + " by " +
                    (_why.Length > 0 ? _why : "Ctrl+Alt+Q") + " (source=" + _exitSource + "). " +
                    "That is a RECORD of an earlier moment, not something that just happened, and it does " +
                    "not say whose keys they were: report it as measured, and do NOT tell the human that " +
                    "they pressed Ctrl+Alt+Q. Nothing drives again until a new computer-use cycle is " +
                    "opened — the plugin opens it on the first computer_* call of a later turn, so " +
                    "the right move is to tell the human what the record says and wait, not to retry. " +
                    "Refused: " + op);
            if (!_stopped || op == null || ReadOnlyOps.Contains(op) || op == "exit") return;
            throw new Exception("ABORTED: the computer-use session is stopped (" + _why +
                "). Nothing that DRIVES the machine runs until the HUMAN lifts it: Ctrl+Alt+R is the " +
                "only key that does, and no tool call of yours can (the old 'or call the resume op' " +
                "was a lie the moment resume became the cycle-opening op). Tell the human to press " +
                "Ctrl+Alt+R, then STOP and wait — do not retry. Ctrl+Alt+Q exits instead. " +
                "Observation tools still work. Refused: " + op);
        }

        public static void Clear()
        {
            bool was = false;
            // The same ordered boundary: re-arming must not interleave with an exit's teardown.
            lock (SyncLock)
            {
                _temporary = null;
                if (!_engaged && !_stopped) return;   // hook + poll both see R: fire once
                // RELEASE FIRST, AND ONLY BELIEVE IT IF IT REALLY HAPPENED (bug, 2026-09-13): the STOP
                // is a fact about the MACHINE, so a release that did not reach the disk (another
                // process holding the file) must leave every in-memory flag, the red border and the
                // monitors exactly as they were — otherwise Ctrl+Alt+R reports "继续", the agent is
                // woken, and the next poll re-adopts the stop. No notification is sent on failure.
                if (!DeleteStopFile())
                {
                    Program.AuditRecord("CLEAR-FAILED",
                        "Ctrl+Alt+R could not release the brake: " + LastStopError + " — the stop stands");
                    return;
                }
                if (CycleLit) Arm(); else Disarm();
                was = _engaged;
                // CLOSE THE PAIR (2026-09-14): the STOP file is DELETED right above, so without this
                // line the only on-disk trace of the brake disappeared with it — the incident could
                // not be reconstructed even in principle. The released `why` is the whole point of
                // the matching ENGAGE line; `via=human-R` says only that Clear() ran, never that the
                // human pressed R (the agent's own recover op reaches recoverTemporary, not this path).
                Program.AuditRecord("RELEASE", "via=human-R-or-external-clear; was=" + (was ? 1 : 0) +
                    "; stopped=" + (_stopped ? 1 : 0) + "; cycleLit=" + (CycleLit ? 1 : 0) +
                    "; releasedWhy=" + _why);
                _engaged = false;
                _stopped = false;
                _why = "";
                // (the release already happened and was verified above — a second delete here was the
                // old body's way of "making sure", and it is exactly what hid the failure)
                try { Glow.Ask(false); } catch { }
                try { Glow.Stopped(false); } catch { }
                // Re-arming re-baselines the human monitor: the travel that tripped the brake must not
                // still be sitting in the accumulator, or the very next poll would brake again.
                if (CycleLit && !_exited) Glow.Thinking(0);
                _agentActAt = 0;
            }
            if (was) Notify("resume", "");
        }

        /// Never leave a button or modifier held down after an abort.
        /// Is this key/button REALLY down right now? The only question a release may be based on.
        static bool KeyIsDown(int vk)
        {
            try { return (Native.GetAsyncKeyState(vk) & 0x8000) != 0; } catch { return false; }
        }

        /// Total EVENTS THE OS ACTUALLY INSERTED by ReleaseStuck() in this process. Counted from
        /// SendInput's return value, never from the plan: a plan of three releases whose SendInput
        /// returned 0 (or threw) must not read as three successes.
        static long _stuckInserted = 0;
        public static long StuckInserted { get { return _stuckInserted; } }

        /// THE PLAN: which releases are justified, given which keys/buttons are down. Pure decision —
        /// no input is sent by this function, which is what lets a fixture measure WHICH events the
        /// release would send without pressing anything on a live desktop.
        ///
        /// A plan proves the DECISION, never that the OS released anything: `StuckInserted` is the
        /// field that reports insertions. Modifier families are therefore resolved to the SPECIFIC
        /// left/right variant that is down (0xA0/0xA1 shift, 0xA2/0xA3 ctrl, 0xA4/0xA5 alt, 0x5B/0x5C
        /// win) and only fall back to the generic VK when the specific ones do not report down — a
        /// release for the wrong variant is exactly the kind of thing a plan string would hide.
        static List<string> StuckPlan(Func<int, bool> down)
        {
            List<string> plan = new List<string>();
            if (down(Native.VK_LBUTTON)) plan.Add("LEFTUP");
            if (down(Native.VK_RBUTTON)) plan.Add("RIGHTUP");
            if (down(Native.VK_MBUTTON)) plan.Add("MIDDLEUP");
            AddModifier(plan, down, new ushort[] { 0xA0, 0xA1 }, Native.VK_SHIFT);   // L/R shift, else shift
            AddModifier(plan, down, new ushort[] { 0xA2, 0xA3 }, Native.VK_CONTROL); // L/R ctrl,  else ctrl
            AddModifier(plan, down, new ushort[] { 0xA4, 0xA5 }, Native.VK_MENU);    // L/R alt,   else alt
            AddModifier(plan, down, new ushort[] { 0x5B, 0x5C }, 0);                // L/R Win,   else none
            return plan;
        }
        static void AddModifier(List<string> plan, Func<int, bool> down, ushort[] specific, int generic)
        {
            // EVERY side that is down gets a release — the `return` that used to sit inside this loop
            // planned ONE release and dropped the other, so an interrupt would leave the second side
            // unreleased (PRODUCTION PLAN measured: down=[160,161] planned only UP:0xA0). Note what
            // that evidence IS: a plan-level measurement on the deployed build; the OS-level residue of
            // a real two-sided hold is NOT measured and is not claimed. The generic VK is a FALLBACK
            // for a state that names no side, never an addition to a specific one — releasing both a
            // specific and the generic form of the same physical key would send a second, needless key-up.
            bool any = false;
            foreach (ushort vk in specific) if (down(vk)) { plan.Add("UP:0x" + vk.ToString("X2")); any = true; }
            if (!any && generic != 0 && down(generic)) plan.Add("UP:0x" + ((ushort)generic).ToString("X2"));
        }

        /// Is this virtual key one of the E0-prefixed "extended" keys? Right Ctrl/Alt (0xA3/0xA5) and
        /// BOTH Windows keys (0x5B left, 0x5C right) are — the Windows keys emit E0 5B / E0 5C, and the
        /// Keyboard Input Overview's extended-key flag section counts them among the extended keys, so
        /// excluding the LEFT one was an omission. Right SHIFT (0xA1) is NOT extended (scan code 0x36,
        /// no E0) and must not be flagged.
        /// SCOPE: this only decides what prefix the synthesised RELEASE carries; the end-to-end effect
        /// on a physically held key is not measured in this round (no key is injected while the machine
        /// is paused for the physical-R acceptance).
        internal static bool IsExtendedVk(ushort vk) { return vk == 0x5B || vk == 0x5C || vk == 0xA3 || vk == 0xA5; }

        /// The same plan for the machine's CURRENT state (read-only: sends nothing).
        public static List<string> StuckPlanForLive() { return StuckPlan(KeyIsDown); }
        /// The same plan for an explicit down-set (the diagnostic op's entry point).
        public static List<string> StuckPlanFor(Func<int, bool> down) { return StuckPlan(down); }

        /// Never leave a button or modifier held down after an abort — AND NEVER INVENT ONE (bug,
        /// 2026-09-13, measured on screen). This used to send LEFTUP/RIGHTUP/MIDDLEUP and
        /// Shift/Ctrl/Alt/Win key-ups UNCONDITIONALLY: a plain pause with no input at all therefore
        /// produced a ghost RIGHTUP (a context menu) and a ghost Alt KEYUP (the menu bar and its
        /// letter hints — the "凭空弹右键菜单和 Alt 提示" report). Every event is now gated on the OS
        /// saying that button/key is really down, while a genuinely held one — an interrupted drag, a
        /// stuck combo — is still released, which is the whole reason this function exists.
        static void ReleaseStuck()
        {
            try { _stuckInserted += Program.ReleaseOwnedInputs(); } catch { }
        }
        static INPUT MouseInput(uint flags)
        {
            INPUT i = new INPUT(); i.type = Native.INPUT_MOUSE; i.u.mi.dwFlags = flags;
            i.u.mi.dwExtraInfo = OwnMagic;
            // Re-baseline the human monitor at the moment of the ACTUAL input — NOT at the start of
            // the op. A click resolves its target first (UIA lookups, hundreds of ms) and only then
            // moves the pointer, so the stamp taken in FailsafeCheck() had long expired by the time
            // the pointer jumped: the monitor read our own 939 px jump as "the human moved the
            // mouse" and braked the session with nobody touching anything (reported 2026-09-12,
            // "hands off the mouse and it lit up red by itself"). Same discipline the keyboard
            // already uses: tag the input where it is SENT.
            AgentActed();
            return i;
        }

        /// Called by every actuation: throws while the brake is on.
        public static void Check(string op)
        {
            SyncFromFile();                  // long ops re-check: the brake can land mid-flight
            // EXIT IS A BRAKE TOO (mid-action stop bug, 2026-09-13): this tested `_engaged` only, so an
            // op entering while the session was already ENDED could still drive. `_stopped` is included
            // for the same reason: a stop that is engaged but not yet marked engaged is still a stop.
            if (_exited)
                throw new Exception("CYCLE-ENDED: computer use was ended for this session" +
                    (_exitAt.Length > 0 ? " at " + _exitAt : "") + " - " + op + " refused. A NEW cycle is " +
                    "opened by the first real computer-use call of a LATER TURN, never by this op and " +
                    "never by resume; observation tools still work. Do not tell the human they pressed anything.");
            if (_engaged || _stopped)
                throw new Exception("ABORTED: the session is stopped (" + _why + ") — " + op +
                    " refused. Nothing that DRIVES this machine runs until the HUMAN lifts it with " +
                    "Ctrl+Alt+R: no tool call of yours can (the resume op opens a cycle, it does not clear " +
                    "a human's brake). Observation tools still work. Tell the human to press Ctrl+Alt+R, " +
                    "then STOP and wait - do not retry. " +
                    "Ctrl+Alt+Q exits the session.");
        }
    }

    // These scopes are exercised with injected devices; native adapters stay at the boundary.
    public static class KeyboardChord
    {
        public static void Run(IList<ushort> keys, Action<ushort, bool> send,
            Action<ushort> release, Func<ushort, bool> isDown, Action hold)
        {
            foreach (ushort key in keys)
                if (isDown(key))
                {
                    var refusal = new Exception("KEY_ALREADY_DOWN: a requested key is already held; no chord input sent.");
                    refusal.Data["code"] = "KEY_ALREADY_DOWN";
                    refusal.Data["outcome"] = "not-dispatched";
                    throw refusal;
                }
            var pressed = new List<ushort>();
            try
            {
                foreach (ushort key in keys) { send(key, false); pressed.Add(key); }
                hold();
                while (pressed.Count > 0)
                {
                    int last = pressed.Count - 1;
                    send(pressed[last], true);
                    pressed.RemoveAt(last);
                }
            }
            catch (Exception original)
            {
                var failed = new List<string>();
                for (int i = pressed.Count - 1; i >= 0; i--)
                    try { release(pressed[i]); }
                    catch { failed.Add("0x" + pressed[i].ToString("X2")); }
                if (failed.Count > 0)
                {
                    var error = new Exception(original.Message + "; KEY_CLEANUP_FAILED: could not release " +
                        string.Join(",", failed.ToArray()) + ". Check the keyboard state before continuing.", original);
                    error.Data["keyCleanup"] = "failed";
                    throw error;
                }
                original.Data["keyCleanup"] = "completed";
                throw;
            }
        }
    }

    // Only complete window-management chords may change their own foreground receiver.
    // Every down still passes the ordinary receiver guard. After the final accepted down,
    // only this chord's owned releases may bypass that guard; human/pause/cancel still win.
    public static class WindowManagementChord
    {
        public static bool IsExact(string canonical)
        {
            switch (canonical)
            {
                case "alt+tab": case "alt+shift+tab": case "alt+esc": case "alt+shift+esc":
                case "win+d": case "win+tab": case "win+left": case "win+right": case "win+up": case "win+down":
                case "rwin+d": case "rwin+tab": case "rwin+left": case "rwin+right": case "rwin+up": case "rwin+down":
                    return true;
                default: return false;
            }
        }

        public static void Run(IList<ushort> keys, Action<ushort, bool> send,
            Action<ushort> release, Func<ushort, bool> isDown, Action hold,
            Action checkContinuation, Action invalidateTarget)
        {
            int acceptedDowns = 0;
            try
            {
                KeyboardChord.Run(keys, delegate(ushort key, bool up) {
                    if (up && acceptedDowns == keys.Count)
                    {
                        checkContinuation();
                        release(key); // ledger-backed: never releases someone else's key
                    }
                    else
                    {
                        send(key, up);
                        if (!up) acceptedDowns++;
                    }
                }, release, isDown, hold);
            }
            finally
            {
                // Even a partial chord can open system UI. No stale sticky/refocus continuation.
                if (acceptedDowns > 0) invalidateTarget();
            }
        }
    }

    public sealed class ClipboardBytes
    {
        public uint Format;
        public byte[] Bytes;
        public ClipboardBytes(uint format, byte[] bytes) { Format = format; Bytes = bytes; }
    }

    public interface IClipboardSession : IDisposable
    {
        uint Sequence { get; }
        List<ClipboardBytes> Snapshot();
        void Replace(List<ClipboardBytes> formats);
    }

    public interface IClipboardAccess
    {
        IClipboardSession Open();
    }

    // Comparison and restoration use the SAME exclusive clipboard lock, not a check-then-write.
    public sealed class ClipboardLease
    {
        readonly IClipboardAccess access;
        readonly List<ClipboardBytes> previous;
        readonly uint written;
        bool finished;
        ClipboardLease(IClipboardAccess access, List<ClipboardBytes> previous, uint written)
        { this.access = access; this.previous = previous; this.written = written; }
        /// Returns null when the previous clipboard cannot be preserved (private formats, odd
        /// sizes). The caller then downgrades to a plain overwrite-paste with a warning rather
        /// than refusing — see Snapshot's incident note (2026-11-04).
        public static ClipboardLease Begin(IClipboardAccess access, string text)
        {
            using (var session = access.Open())
            {
                if (session.Sequence == 0) throw new Exception("Clipboard sequence unavailable; clipboard was not changed.");
                var previous = session.Snapshot(); // null = cannot preserve: caller downgrades, we do not clear anything here
                if (previous == null) return null;
                try
                {
                    session.Replace(new List<ClipboardBytes> {
                        new ClipboardBytes(13, Encoding.Unicode.GetBytes(text + "\0")) });
                }
                catch (Exception writeError)
                {
                    try { session.Replace(previous); }
                    catch { throw new Exception("CLIPBOARD_WRITE_AND_RESTORE_FAILED: inspect clipboard before retrying.", writeError); }
                    throw;
                }
                uint written = session.Sequence;
                if (written == 0)
                {
                    session.Replace(previous);
                    throw new Exception("Clipboard sequence unavailable after write; previous bytes restored.");
                }
                return new ClipboardLease(access, previous, written);
            }
        }
        public bool StillOwned()
        {
            using (var session = access.Open()) { return !finished && session.Sequence != 0 && session.Sequence == written; }
        }
        public string Restore()
        {
            if (finished) return "already-finished";
            using (var session = access.Open())
            {
                if (session.Sequence == 0) throw new Exception("Clipboard sequence unavailable; restoration skipped.");
                if (session.Sequence != written) { finished = true; return "skipped-changed"; }
                session.Replace(previous);
                finished = true;
                return "restored";
            }
        }
    }

    // Copy only explicitly supported HGLOBAL formats. Unknown/private or GDI formats cannot be
    // snapshotted — Snapshot returns null for them and the caller downgrades to
    // paste-without-restore with a warning (incident 2026-11-04) instead of losing the paste.
    public sealed class NativeClipboardAccess : IClipboardAccess, IDisposable
    {
        readonly NativeWindow window = new NativeWindow();
        public NativeClipboardAccess()
        {
            window.CreateHandle(new CreateParams { Caption = "DSH clipboard lease", Parent = new IntPtr(-3) });
        }
        public void Dispose() { window.DestroyHandle(); }
        public IClipboardSession Open() { return new Session(window.Handle); }
        [DllImport("user32.dll", SetLastError = true)] static extern bool OpenClipboard(IntPtr owner);
        [DllImport("user32.dll")] static extern bool CloseClipboard();
        [DllImport("user32.dll", SetLastError = true)] static extern bool EmptyClipboard();
        [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
        [DllImport("user32.dll", SetLastError = true)] static extern uint EnumClipboardFormats(uint format);
        [DllImport("user32.dll", SetLastError = true)] static extern IntPtr GetClipboardData(uint format);
        [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetClipboardData(uint format, IntPtr data);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClipboardFormatName(uint format, StringBuilder name, int count);
        [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GlobalAlloc(uint flags, UIntPtr bytes);
        [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GlobalLock(IntPtr memory);
        [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr memory);
        [DllImport("kernel32.dll")] static extern UIntPtr GlobalSize(IntPtr memory);
        [DllImport("kernel32.dll")] static extern IntPtr GlobalFree(IntPtr memory);
        [DllImport("kernel32.dll")] static extern void SetLastError(uint error);
        public static bool Supported(uint format, string name)
        {
            if (format == 1 || format == 7 || format == 8 || format == 13 || format == 15 || format == 16 || format == 17) return true;
            if (format < 0xC000) return false;
            return name == "HTML Format" || name == "Rich Text Format" || name == "Rich Text Format Without Objects" ||
                name == "PNG" || name == "CSV" || name == "text/html" || name == "text/plain";
        }
        sealed class Session : IClipboardSession
        {
            bool opened;
            public Session(IntPtr owner)
            {
                for (int attempt = 0; attempt < 8; attempt++)
                {
                    if (OpenClipboard(owner)) { opened = true; return; }
                    Thread.Sleep(10);
                }
                throw new Exception("Clipboard busy; exclusive access unavailable.");
            }
            public uint Sequence { get { return GetClipboardSequenceNumber(); } }
            public void Dispose() { if (opened) { CloseClipboard(); opened = false; } }
            /// Returns null when the current clipboard cannot be fully snapshotted (private or GDI
            /// formats, too many/oversized entries, lock failures). NULL MEANS "cannot preserve",
            /// not "refuse to work" (human incident 2026-11-04): a WeChat-session clipboard carried
            /// private format 49161, paste was refused, the JS auto-fallback re-typed 37 CJK chars
            /// as unicode keystrokes and a garbled message actually went out. Losing an opaque
            /// clipboard item is a recoverable local cost; a mis-typed external message is not —
            /// so the caller downgrades to paste-without-restore instead of refusing.
            public List<ClipboardBytes> Snapshot()
            {
                var formats = new List<uint>();
                uint format = 0;
                while (true)
                {
                    SetLastError(0);
                    format = EnumClipboardFormats(format);
                    if (format == 0)
                    {
                        if (Marshal.GetLastWin32Error() != 0) return null;
                        break;
                    }
                    var name = new StringBuilder(256);
                    if (format >= 0xC000) GetClipboardFormatName(format, name, name.Capacity);
                    if (!Supported(format, name.ToString())) return null;
                    formats.Add(format);
                    if (formats.Count > 64) return null;
                }
                var result = new List<ClipboardBytes>();
                long total = 0;
                foreach (uint id in formats)
                {
                    IntPtr handle = GetClipboardData(id);
                    if (handle == IntPtr.Zero) return null;
                    ulong size = GlobalSize(handle).ToUInt64();
                    if (size == 0 || size > 32 * 1024 * 1024 || total + (long)size > 32 * 1024 * 1024) return null;
                    total += (long)size;
                    IntPtr data = GlobalLock(handle);
                    if (data == IntPtr.Zero) return null;
                    try
                    {
                        var bytes = new byte[(int)size]; Marshal.Copy(data, bytes, 0, bytes.Length);
                        result.Add(new ClipboardBytes(id, bytes));
                    }
                    finally { GlobalUnlock(handle); }
                }
                return result;
            }
            public void Replace(List<ClipboardBytes> formats)
            {
                // Allocate and copy everything before EmptyClipboard so allocation failure is harmless.
                var handles = new List<IntPtr>();
                try
                {
                    foreach (var format in formats)
                    {
                        IntPtr handle = GlobalAlloc(0x0002, new UIntPtr((uint)format.Bytes.Length));
                        if (handle == IntPtr.Zero) throw new Exception("Clipboard allocation failed.");
                        handles.Add(handle);
                        IntPtr data = GlobalLock(handle);
                        if (data == IntPtr.Zero) throw new Exception("Clipboard allocation lock failed.");
                        try { Marshal.Copy(format.Bytes, 0, data, format.Bytes.Length); }
                        finally { GlobalUnlock(handle); }
                    }
                    if (!EmptyClipboard()) throw new Exception("Clipboard clear failed.");
                    for (int i = 0; i < formats.Count; i++)
                    {
                        if (SetClipboardData(formats[i].Format, handles[i]) == IntPtr.Zero)
                            throw new Exception("Clipboard write failed for format " + formats[i].Format);
                        handles[i] = IntPtr.Zero; // ownership transferred to Windows
                    }
                }
                finally { foreach (IntPtr handle in handles) if (handle != IntPtr.Zero) GlobalFree(handle); }
            }
        }
    }

    // An HWND capture session owns its frames, D3D device and CPU copies only for this request.
    sealed class WindowFrames : IDisposable
    {
        [ComImport, Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IItemInterop {
            [PreserveSig] int CreateForWindow(IntPtr hwnd, ref Guid iid, out IntPtr item);
            [PreserveSig] int CreateForMonitor(IntPtr monitor, ref Guid iid, out IntPtr item);
        }
        [DllImport("d3d11.dll")]
        static extern int D3D11CreateDevice(IntPtr adapter, int driver, IntPtr software, uint flags,
            IntPtr levels, uint count, uint sdk, out IntPtr device, out int feature, out IntPtr context);
        [DllImport("d3d11.dll")]
        static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgi, out IntPtr device);
        [DllImport("dwmapi.dll")]
        static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out RECT bounds, int size);

        IDirect3DDevice device;
        Direct3D11CaptureFramePool pool;
        GraphicsCaptureSession session;
        GraphicsCaptureItem item;
        readonly int width, height;
        public readonly RECT Bounds, WindowBounds;
        public byte[] Pixels { get; private set; }
        public long CapturedAt { get; private set; }
        byte[] signature;

        static IDirect3DDevice CreateDevice()
        {
            IntPtr native = IntPtr.Zero, context = IntPtr.Zero, dxgi = IntPtr.Zero, projected = IntPtr.Zero;
            try {
                int level;
                int hr = D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 32, IntPtr.Zero, 0, 7, out native, out level, out context);
                if (hr < 0) Marshal.ThrowExceptionForHR(D3D11CreateDevice(IntPtr.Zero, 5, IntPtr.Zero, 32, IntPtr.Zero, 0, 7, out native, out level, out context));
                Guid iid = new Guid("54EC77FA-1377-44E6-8C32-88FD5F44C84C");
                Marshal.ThrowExceptionForHR(Marshal.QueryInterface(native, ref iid, out dxgi));
                Marshal.ThrowExceptionForHR(CreateDirect3D11DeviceFromDXGIDevice(dxgi, out projected));
                return (IDirect3DDevice)Marshal.GetObjectForIUnknown(projected);
            } finally {
                foreach (IntPtr p in new IntPtr[] { projected, dxgi, context, native }) if (p != IntPtr.Zero) Marshal.Release(p);
            }
        }

        public WindowFrames(IntPtr hwnd, RECT window)
        {
            try {
                if (!GraphicsCaptureSession.IsSupported()) throw new NotSupportedException("Windows Graphics Capture is unavailable");
                var factory = (IItemInterop)WindowsRuntimeMarshal.GetActivationFactory(typeof(GraphicsCaptureItem));
                Guid iid = new Guid("79C3F95B-31F7-4EC2-A464-632EF5D30760");
                IntPtr ptr;
                Marshal.ThrowExceptionForHR(factory.CreateForWindow(hwnd, ref iid, out ptr));
                try { item = (GraphicsCaptureItem)Marshal.GetObjectForIUnknown(ptr); }
                finally { Marshal.Release(ptr); }
                WindowBounds = window;
                width = item.Size.Width; height = item.Size.Height;
                RECT dwm;
                if (DwmGetWindowAttribute(hwnd, 9, out dwm, Marshal.SizeOf(typeof(RECT))) == 0 &&
                    dwm.Right - dwm.Left == width && dwm.Bottom - dwm.Top == height) Bounds = dwm;
                else if (window.Right - window.Left == width && window.Bottom - window.Top == height) Bounds = window;
                else throw new Exception("capture surface and window bounds differ; observe again after resizing");
                device = CreateDevice();
                pool = Direct3D11CaptureFramePool.CreateFreeThreaded(device, DirectXPixelFormat.B8G8R8A8UIntNormalized, 2, item.Size);
                session = pool.CreateCaptureSession(item);
                if (Windows.Foundation.Metadata.ApiInformation.IsPropertyPresent("Windows.Graphics.Capture.GraphicsCaptureSession", "IsCursorCaptureEnabled"))
                    session.IsCursorCaptureEnabled = false;
                session.StartCapture();
            } catch { Dispose(); throw; }
        }

        public byte[] Sample()
        {
            var timer = Stopwatch.StartNew();
            Direct3D11CaptureFrame frame;
            while ((frame = pool.TryGetNextFrame()) == null) {
                if (Pixels != null) return signature; // this session already delivered the current surface
                if (timer.ElapsedMilliseconds >= 900) throw new TimeoutException("window produced no capture frame");
                Thread.Sleep(8);
            }
            using (frame) {
                if (frame.ContentSize.Width != width || frame.ContentSize.Height != height) throw new Exception("window resized during capture");
                var copy = SoftwareBitmap.CreateCopyFromSurfaceAsync(frame.Surface, BitmapAlphaMode.Ignore);
                var task = copy.AsTask();
                if (!task.Wait(900)) {
                    copy.Cancel();
                    task.ContinueWith(t => { if (t.Status == System.Threading.Tasks.TaskStatus.RanToCompletion) t.Result.Dispose(); else if (t.IsFaulted) GC.KeepAlive(t.Exception); });
                    throw new TimeoutException("timed out reading window pixels");
                }
                using (var bitmap = task.Result) {
                    if (bitmap.PixelWidth != width || bitmap.PixelHeight != height) throw new Exception("surface size changed");
                    if (Pixels == null) Pixels = new byte[checked(width * height * 4)];
                    bitmap.CopyToBuffer(Pixels.AsBuffer());
                }
                CapturedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                // RGB samples detect small color-only updates that a global mean can miss.
                byte[] next = new byte[((width + 3) / 4) * ((height + 3) / 4) * 3]; int n = 0;
                for (int y = 0; y < height; y += 4)
                    for (int x = 0; x < width; x += 4) {
                        int offset = (y * width + x) * 4;
                        next[n++] = Pixels[offset]; next[n++] = Pixels[offset + 1]; next[n++] = Pixels[offset + 2];
                    }
                signature = next;
            }
            return signature;
        }

        public byte[] Signature { get { return signature; } }

        public Bitmap ToBitmap()
        {
            Bitmap target = new Bitmap(width, height, PixelFormat.Format32bppRgb);
            var lockBits = target.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.WriteOnly, PixelFormat.Format32bppRgb);
            try { Marshal.Copy(Pixels, 0, lockBits.Scan0, Pixels.Length); }
            finally { target.UnlockBits(lockBits); }
            return target;
        }
        public void Dispose()
        {
            try { if (session != null) session.Dispose(); }
            finally { try { if (pool != null) pool.Dispose(); } finally { if (device != null) device.Dispose(); } }
        }
    }

    // A standby process has no desktop protocol, hooks, lease or input observer.
    // Only the host's redirected pipe can transfer control to the normal entry.
    static class WorkerStart
    {
        // Resolve and compile only these managed bodies. In particular, do not
        // call them, run class constructors explicitly, or start a UIA thread.
        static void CompileOnly(Type owner, params string[] names)
        {
            const System.Reflection.BindingFlags flags = System.Reflection.BindingFlags.DeclaredOnly |
                System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.Public |
                System.Reflection.BindingFlags.NonPublic;
            foreach (string name in names)
                System.Runtime.CompilerServices.RuntimeHelpers.PrepareMethod(owner.GetMethod(name, flags).MethodHandle);
        }

        // Load the first-frame fonts and GDI+ text pipeline into this
        // process while discovery is in flight. Draw only a fixed label into
        // private memory. No screen DC, window, hook or application query.
        static void WarmNoticeText()
        {
            try
            {
                using (var image = new System.Drawing.Bitmap(128, 48))
                using (var canvas = System.Drawing.Graphics.FromImage(image))
                using (var title = new Font("Microsoft YaHei UI", 12.5f, FontStyle.Bold))
                using (var detail = new Font("Microsoft YaHei UI", 9f))
                using (var brush = new SolidBrush(Color.White))
                {
                    canvas.DrawString("即将开始", title, brush, 0f, 0f);
                    canvas.DrawString("Ctrl+Esc 暂停", detail, brush, 0f, 24f);
                }
            }
            catch (ArgumentException) { }
            catch (System.Runtime.InteropServices.ExternalException) { }
            // Optional cache only. Actual presentation still has to succeed.
        }

        static void WarmManagedCode()
        {
            CompileOnly(typeof(Program), "StartWorker", "Handle", "HandleCore", "PrepareActuation", "RuntimeIdentity",
                "WaitForQuietInput", "CheckHumanInput", "EnsureDesktopOwnership", "WriteLine");
            CompileOnly(typeof(Panic), "Init", "HookThread", "RequireControlHooks", "RequireNormalDesktop",
                "CheckOp", "Check", "TryLightCycle", "CooperationState", "SyncFromFile", "SyncExitedFromFile");
            CompileOnly(typeof(Program), "IsSelectionNotice", "IsRunningSelectionNotice");
            // Compile before a possible read. Never instantiate a UIA object,
            // ask for a window identity or collect any text while on standby.
            CompileOnly(typeof(Program), "BoundStartTicks", "UiWindowWitness", "UiClockMs", "Uia", "ReadDocument");
            CompileOnly(typeof(Glow), "RenderOverlay", "RenderFrames", "PaintPreparation", "PaintBlue",
                "StartPreparation", "EnsureStarted", "ThreadProc", "Run", "PumpOverlayMessages",
                "PreparationPresented", "VisibleElapsed", "WaitForPreparationFrame", "WithGraphics",
                "PaintEdgeRail", "OverlayDisplay", "AddRound", "EdgeRailThickness");
            // Independent scratch serializer. No protocol messages, worker
            // state, or host data enter this round trip.
            var codec = new JavaScriptSerializer();
            string empty = codec.Serialize(new Dictionary<string, object>());
            if (empty != "{}" || codec.Deserialize<Dictionary<string, object>>(empty).Count != 0)
                throw new InvalidOperationException();
        }

        [STAThread]
        static int Main(string[] args)
        {
            const string key = "DSH_CU_STANDBY";
            string token = Environment.GetEnvironmentVariable(key);
            if (token != null || (args.Length > 0 && args[0] == "--standby"))
            {
                Guid nonce;
                if (args.Length != 1 || args[0] != "--standby" || !Guid.TryParseExact(token, "N", out nonce) ||
                    token != nonce.ToString("N") || !Console.IsInputRedirected || !Console.IsOutputRedirected ||
                    Environment.GetEnvironmentVariable("DSH_CU_BOUND_WINDOW") != "1" ||
                    Environment.GetEnvironmentVariable("DSH_CU_STRICT_CYCLE") != "1") return 2;
                try {
                    int finished = 0;
                    using (var timeout = new System.Threading.Timer(delegate {
                        if (Interlocked.CompareExchange(ref finished, 1, 0) == 0) Environment.Exit(2);
                    }, null, 10000, Timeout.Infinite)) {
                        WarmManagedCode();
                        WarmNoticeText();
                        var input = Console.OpenStandardInput();
                        foreach (byte b in Encoding.ASCII.GetBytes("START " + token + "\n"))
                            if (input.ReadByte() != b) return 2;
                        if (Interlocked.CompareExchange(ref finished, 1, 0) != 0) return 2;
                    }
                    Environment.SetEnvironmentVariable(key, null);
                } catch { return 2; }
                args = new string[0];
            }
            return Program.StartWorker(args);
        }
    }

    static class Program
    {
        public const int ProtocolVersion = 2;
        public static readonly string WorkerGeneration = Guid.NewGuid().ToString("N");
        static Dictionary<string, object> RuntimeIdentity()
        {
            var identity = Dict("packageVersion", Environment.GetEnvironmentVariable("DSH_CU_PACKAGE_VERSION") ?? "unreported",
                "buildId", Environment.GetEnvironmentVariable("DSH_CU_BUILD_ID") ?? "unreported",
                "sourceHash", Environment.GetEnvironmentVariable("DSH_CU_SOURCE_HASH") ?? "unreported",
                "binaryHash", Environment.GetEnvironmentVariable("DSH_CU_BINARY_HASH") ?? "unreported",
                "protocolVersion", ProtocolVersion, "workerGeneration", WorkerGeneration, "backgroundOnly", true,
                "strictCycle", ForegroundGuard.Enabled, "backgroundRadioSelect", ForegroundGuard.Enabled);
            if (BoundWindow.Enabled) identity["strictWindowControls"] = true;
            if (IsolatedTest.Enabled) {
                IsolatedTest.Check();
                identity["isolatedNonInput"] = true;
                if (IsolatedTest.ReadOnly) identity["isolatedReadOnly"] = true;
                identity["isolatedHwnd"] = IsolatedTest.Window.ToInt32();
                identity["isolatedPid"] = IsolatedTest.Pid;
                if (IsolatedTest.DualRead) identity["isolatedTargets"] = IsolatedTest.ReadTargets();
            }
            return identity;
        }

        // Separate evidence for an isolated regression host. This does NOT prove a
        // background window on the input desktop. The scope is fixed before ready,
        // cannot be supplied by a tool and cannot expand to additional applications.
        internal static class IsolatedTest
        {
            const string Prefix = "DshIsolatedTest-";
            const string FixtureHash = "a3c323cd9c2739b7d19b40ad83d6f6956c14b0e52676a5ed2b4108701d1f3df9";
            internal const string Evidence = "isolated-noninput";
            static readonly string requested = Environment.GetEnvironmentVariable("DSH_CU_ISOLATED_TEST_TARGET");
            static readonly string second = Environment.GetEnvironmentVariable("DSH_CU_ISOLATED_TEST_TARGET_2");
            internal static readonly bool Enabled = requested != null || second != null;
            internal static readonly bool ReadOnly = Enabled && Environment.GetEnvironmentVariable("DSH_CU_ISOLATED_READ_ONLY") == "1";
            internal static readonly bool DualRead = ReadOnly && second != null;
            internal static IntPtr Window { get; private set; }
            internal static int Pid { get; private set; }
            static string desktop, jobName, witness;
            static uint windowThread, hostThread;
            static Process host, self, app;
            static IntPtr secondWindow;
            static uint secondThread;
            static Process secondApp;
            static string secondWitness;
            static int secondPid, reserved;
            static volatile bool failed;
            [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
            static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
            [DllImport("kernel32.dll")]
            static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
            [DllImport("kernel32.dll")]
            static extern bool QueryInformationJobObject(IntPtr job, int type, out ExtendedJobLimits limits, int size, out int returned);
            [StructLayout(LayoutKind.Sequential)]
            struct JobLimits {
                public long perProcess, perJob; public uint flags; public UIntPtr min, max;
                public uint active; public UIntPtr affinity; public uint priority, scheduling;
            }
            [StructLayout(LayoutKind.Sequential)]
            struct ExtendedJobLimits {
                public JobLimits basic;
                public ulong readOps, writeOps, otherOps, readBytes, writeBytes, otherBytes;
                public UIntPtr processMemory, jobMemory, peakProcess, peakJob;
            }
            [DllImport("user32.dll")] internal static extern IntPtr GetProcessWindowStation();
            internal static string Name(IntPtr obj) {
                int needed;
                var name = new StringBuilder(256);
                if (obj == IntPtr.Zero || !Native.GetUserObjectInformation(obj, 2, name, 512, out needed))
                    throw new InvalidOperationException();
                return name.ToString();
            }
            static bool Member(Process process, IntPtr job) {
                bool member;
                return !process.HasExited && IsProcessInJob(process.Handle, job, out member) && member;
            }
            static bool SameJob() {
                // Never keep a job handle open across calls: the launcher owns its lifetime.
                IntPtr job = OpenJobObject(4 /* JOB_OBJECT_QUERY */, false, jobName);
                if (job == IntPtr.Zero) return false;
                try {
                    ExtendedJobLimits limits; int count;
                    return QueryInformationJobObject(job, 9, out limits, Marshal.SizeOf(typeof(ExtendedJobLimits)), out count) &&
                        (limits.basic.flags & 0x2000) != 0 && (limits.basic.flags & 0x1800) == 0 &&
                        Member(host, job) && Member(self, job) && Member(app, job) &&
                        (secondApp == null || Member(secondApp, job));
                } finally { Native.CloseHandle(job); }
            }
            static bool DesktopOk() {
                IntPtr input = Native.OpenInputDesktop(0, false, 1);
                if (input == IntPtr.Zero) return false;
                try {
                    return String.Equals(Name(GetProcessWindowStation()), "WinSta0", StringComparison.OrdinalIgnoreCase) &&
                        Name(input) == "Default" && Name(Native.GetThreadDesktop(Native.GetCurrentThreadId())) == desktop &&
                        Name(Native.GetThreadDesktop(hostThread)) == desktop &&
                        Name(Native.GetThreadDesktop(windowThread)) == desktop &&
                        (secondThread == 0 || Name(Native.GetThreadDesktop(secondThread)) == desktop) &&
                        Native.GetForegroundWindow() == IntPtr.Zero;
                } finally { Native.CloseDesktop(input); }
            }
            static bool LiveWindow(IntPtr hwnd, int pid, uint thread) {
                uint owner;
                return Native.GetWindowThreadProcessId(hwnd, out owner) == thread &&
                    owner == pid && GetAncestor(hwnd, 2) == hwnd && Native.IsWindowVisible(hwnd) &&
                    Native.IsWindowEnabled(hwnd) && !Native.IsIconic(hwnd);
            }
            static bool Bound() {
                return !failed && SameJob() && DesktopOk() && LiveWindow(Window, Pid, windowThread) &&
                    (!DualRead || LiveWindow(secondWindow, secondPid, secondThread)) && !failed;
            }
            static bool ReadFixture(IntPtr hwnd, int pid) {
                string exe = Path.GetFileName(ProcessImagePath((uint)pid));
                return BoundWindow.Enabled && ClassOf(hwnd) == "Chrome_WidgetWin_1" &&
                    (String.Equals(exe, "chrome.exe", StringComparison.OrdinalIgnoreCase) ||
                     String.Equals(exe, "code.exe", StringComparison.OrdinalIgnoreCase));
            }
            internal static bool Initialize() {
                try {
                    if (requested == null || (second != null && !ReadOnly)) return false;
                    desktop = Environment.GetEnvironmentVariable("DSH_PRIVATE_TEST_DESKTOP");
                    if (!ForegroundGuard.Enabled || Environment.GetEnvironmentVariable("DSH_PRIVATE_TEST_ACTIVE") != "1" ||
                        desktop == null || !desktop.StartsWith(Prefix, StringComparison.Ordinal)) return false;
                    string uuid = desktop.Substring(Prefix.Length);
                    Guid id; int hwnd, pid, parent; uint owner;
                    var pair = requested.Split(':');
                    if (!Guid.TryParseExact(uuid, "D", out id) || id.ToString("D") != uuid ||
                        uuid[14] != '4' || "89ab".IndexOf(uuid[19]) < 0 || pair.Length != 2 ||
                        !Int32.TryParse(pair[0], out hwnd) || hwnd <= 0 || !Int32.TryParse(pair[1], out pid) || pid <= 0 ||
                        !Int32.TryParse(Environment.GetEnvironmentVariable("DSH_CU_HOST_PID"), out parent) ||
                        parent <= 0 || parent == pid) return false;
                    jobName = @"Local\DshIsolatedJob-" + uuid;
                    Window = new IntPtr(hwnd); Pid = pid;
                    self = Process.GetCurrentProcess(); app = Process.GetProcessById(pid); host = Process.GetProcessById(parent);
                    if (self.Id == pid || self.Id == parent || !SameJob() ||
                        // A read-only renderer descends from the owned app launcher.
                        // The mutable form must still be a direct child.
                        !ProcessDescendsFrom(self.Id, parent, true) || !ProcessDescendsFrom(pid, parent, !ReadOnly) ||
                        app.StartTime < host.StartTime || self.StartTime < app.StartTime) return false;
                    var first = host.Threads[0];
                    foreach (ProcessThread thread in host.Threads) if (thread.StartTime < first.StartTime) first = thread;
                    hostThread = (uint)first.Id;
                    if (DualRead) {
                        int other;
                        var pair2 = second.Split(':');
                        if (pair2.Length != 2 || !Int32.TryParse(pair2[0], out other) || other <= 0 || other == hwnd ||
                            !Int32.TryParse(pair2[1], out secondPid) || secondPid <= 0 || secondPid == Pid ||
                            secondPid == parent || secondPid == self.Id || second != other + ":" + secondPid ||
                            requested != hwnd + ":" + pid) return false;
                        secondApp = Process.GetProcessById(secondPid);
                        if (!SameJob() || !ProcessDescendsFrom(secondPid, parent, false) ||
                            secondApp.StartTime < host.StartTime || self.StartTime < secondApp.StartTime) return false;
                        secondWindow = new IntPtr(other);
                        secondThread = Native.GetWindowThreadProcessId(secondWindow, out owner);
                        if (secondThread == 0 || owner != secondPid) return false;
                    }
                    windowThread = Native.GetWindowThreadProcessId(Window, out owner);
                    if (owner != pid || windowThread == 0 || !Bound()) return false;
                    // Read-only targets are fixed before ready. This worker
                    // cannot use the form mutation protocol or prepare input.
                    if (ReadOnly) {
                        if (!ReadFixture(Window, Pid) || (DualRead && !ReadFixture(secondWindow, secondPid))) return false;
                        if (DualRead) secondWitness = UiWindowWitness(secondWindow);
                    } else using (var file = File.OpenRead(ProcessImagePath((uint)pid)))
                    using (var sha = System.Security.Cryptography.SHA256.Create())
                        if (BitConverter.ToString(sha.ComputeHash(file)).Replace("-", "").ToLowerInvariant() != FixtureHash)
                            return false;
                    witness = UiWindowWitness(Window);
                    Check();
                    return true;
                } catch { return false; }
            }
            internal static void Invalidate() { failed = true; }
            internal static void PollDesktop() {
                try { if (!DesktopOk()) failed = true; } catch { failed = true; }
            }
            internal static void Check() {
                try {
                    if (Bound() && UiWindowWitness(Window) == witness &&
                        (!DualRead || UiWindowWitness(secondWindow) == secondWitness) && !failed) return;
                } catch { }
                failed = true;
                throw InputInterrupted("BACKGROUND_FOCUS", _operationDispatched
                    ? "Private desktop evidence lost after submission. Outcome unknown. Do not replay."
                    : "Private desktop or target evidence lost. Stop this worker.");
            }
            internal static object[] ReadTargets() {
                return new object[] { Dict("hwnd", Window.ToInt32(), "pid", Pid),
                    Dict("hwnd", secondWindow.ToInt32(), "pid", secondPid) };
            }
            static int Owner(int hwnd) {
                return hwnd == Window.ToInt32() ? Pid : DualRead && hwnd == secondWindow.ToInt32() ? secondPid : 0;
            }
            // Only the serial request loop writes reserved. A failed or abandoned
            // preview cannot be exchanged for another window, even after Reset.
            internal static void BeginPreview(int hwnd) {
                if (!DualRead || failed || reserved != 0 || Owner(hwnd) == 0)
                    throw NotDispatched("BACKGROUND_SCOPE", "A new isolated preview is unavailable.");
                reserved = hwnd;
            }
            internal static bool Matches(int hwnd, uint pid) {
                return pid != 0 && (!DualRead || reserved == hwnd) && pid == Owner(hwnd);
            }
            internal static void CompleteRead(int hwnd, int pid, Dictionary<string,object> data) {
                if (!DualRead || failed || !Matches(hwnd, (uint)pid) ||
                    !Object.Equals(data["hwnd"], (long)hwnd) || !Object.Equals(data["pid"], (uint)pid) ||
                    !Object.Equals(data["documentOnly"], true))
                    throw NotDispatched("BACKGROUND_SCOPE", "Isolated document identity changed.");
                reserved = 0;
            }
            internal static bool Fields(Dictionary<string,object> a, params string[] fields) {
                return a.Keys.All(k => k == "__cycle" || k == "__kickoff" || k == "__inputSeries" ||
                    (BoundWindow.Enabled && (k == "__hostDebug" || k == "__hostFull") && a[k] is bool) ||
                    fields.Contains(k));
            }
            internal static bool Allowed(string op, Dictionary<string,object> a) {
                if (a == null || !a.ContainsKey("__cycle") || !Object.Equals(a["__cycle"], true)) return false;
                if (ReadOnly) {
                    if (!BoundWindow.Enabled || !a.ContainsKey("hwnd") || !(a["hwnd"] is int) ||
                        !a.ContainsKey("documentText") || !Object.Equals(a["documentText"], true)) return false;
                    int hwnd = (int)a["hwnd"], pid = Owner(hwnd);
                    if (pid == 0 || (DualRead && reserved !=
                        (op == "windowBinding" && GetB(a, "preview", false) ? 0 : hwnd))) return false;
                    if (op == "windowBinding") return Fields(a, "hwnd", "documentText", "preview", "previewId");
                    return op == "uia" && a.ContainsKey("expectPid") && Object.Equals(a["expectPid"], pid) && ControlShape(op, a);
                }
                if (a.ContainsKey("documentText")) return false;
                if (op == "cuaPrepare")
                    return Fields(a, "selection", "activation", "selectionNotice", "selectionRunning", "selectionMethod") &&
                        ((!a.ContainsKey("selectionRunning") && !a.ContainsKey("selectionMethod")) || IsRunningSelectionNotice(op, a)) &&
                        a.ContainsKey("selection") && a["selection"] is bool &&
                        a.ContainsKey("activation") && a["activation"] is bool &&
                        a.ContainsKey("selectionNotice") && a["selectionNotice"] is bool;
                if (op == "focus")
                    return Fields(a, "expectHwnd", "strictHwnd", "refocus") &&
                        a.ContainsKey("expectHwnd") && Object.Equals(a["expectHwnd"], Window.ToInt32()) &&
                        a.ContainsKey("strictHwnd") && Object.Equals(a["strictHwnd"], true) &&
                        a.ContainsKey("refocus") && Object.Equals(a["refocus"], false);
                if (!a.ContainsKey("hwnd") || !Object.Equals(a["hwnd"], Window.ToInt32())) return false;
                if (op == "windowBinding") return BoundWindow.Enabled && Fields(a, "hwnd");
                return a.ContainsKey("expectPid") && Object.Equals(a["expectPid"], Pid) && ControlShape(op, a);
            }
            internal static bool ControlShape(string op, Dictionary<string,object> a) {
                if (a.ContainsKey("binding") != BoundWindow.Enabled) return false;
                if (a.ContainsKey("documentText"))
                    return BoundWindow.Enabled && op == "uia" && Object.Equals(a["documentText"], true) &&
                        Fields(a, "hwnd", "expectPid", "binding", "query", "targets", "depth", "maxNodes", "limit", "budgetMs", "documentText") &&
                        a.ContainsKey("query") && Object.Equals(a["query"], true) &&
                        a.ContainsKey("targets") && Object.Equals(a["targets"], false);
                if (op == "uia")
                    return Fields(a, "hwnd", "expectPid", "binding", "query", "targets", "depth", "maxNodes", "limit", "budgetMs") &&
                        a.ContainsKey("query") && Object.Equals(a["query"], true) && a.ContainsKey("targets") && a["targets"] is bool;
                if (op != "uiaAct" || !Fields(a, "hwnd", "expectPid", "binding", "target", "action", "requireUnique", "backgroundOnly", "value") ||
                    !a.ContainsKey("target") || String.IsNullOrEmpty(a["target"] as string) ||
                    !a.ContainsKey("backgroundOnly") || !Object.Equals(a["backgroundOnly"], true) ||
                    !a.ContainsKey("requireUnique") || !Object.Equals(a["requireUnique"], true)) return false;
                string action = GetS(a, "action", "");
                return action == "setValue" ? a.ContainsKey("value") && a["value"] is string :
                    (action == "invoke" || action == "select") && !a.ContainsKey("value");
            }
        }
        // A host-only native observation. Neither an HWND nor a returned nonce
        // grants access. The host must independently authorize every request.
        static class BoundWindow
        {
            internal static readonly bool Enabled = Environment.GetEnvironmentVariable("DSH_CU_BOUND_WINDOW") == "1";
            internal static bool Applies(string op) {
                return Enabled && (op == "windowBinding" || op == "uia" || op == "uiaAct");
            }
            internal static bool Allowed(string op, Dictionary<string,object> a) {
                if (!Applies(op)) return op != "windowBinding" && (a == null || (!a.ContainsKey("binding") && !a.ContainsKey("documentText")));
                if (!ForegroundGuard.Enabled || a == null || !a.ContainsKey("__cycle") || !Object.Equals(a["__cycle"], true) ||
                    !a.ContainsKey("hwnd") || !(a["hwnd"] is int) || (int)a["hwnd"] <= 0) return false;
                if (op == "windowBinding") {
                    if (!a.ContainsKey("documentText")) return IsolatedTest.Fields(a, "hwnd");
                    return Object.Equals(a["documentText"], true) &&
                        ((IsolatedTest.Fields(a, "hwnd", "documentText", "preview") &&
                            a.ContainsKey("preview") && Object.Equals(a["preview"], true)) ||
                         (IsolatedTest.Fields(a, "hwnd", "documentText", "previewId") &&
                            a.ContainsKey("previewId") && a["previewId"] is string && ((string)a["previewId"]).Length == 32));
                }
                return a.ContainsKey("expectPid") && a["expectPid"] is int && (int)a["expectPid"] > 0 &&
                    a.ContainsKey("binding") && a["binding"] is string && IsolatedTest.ControlShape(op, a);
            }

            sealed class Identity {
                internal int hwnd, pid;
                internal bool documentText, foreground;
                internal uint thread;
                internal string title, image, desktop, started, witness, token;
                internal readonly long epoch = Panic.InputEpoch, revision = Panic.HumanRevision;
                internal readonly Stopwatch clock = Stopwatch.StartNew();
                internal bool Current {
                    get { return clock.ElapsedMilliseconds < 60000 && epoch == Panic.InputEpoch &&
                        revision == Panic.HumanRevision && !Panic.Stopped && !Panic.Exited && !Panic.Engaged; }
                }
                internal bool Same(Identity other) {
                    return Current && foreground == other.foreground && MatchesPreview(other);
                }
                internal bool MatchesPreview(Identity other) {
                    return other.Current && clock.ElapsedMilliseconds < 60000 && revision == other.revision &&
                        hwnd == other.hwnd && pid == other.pid && documentText == other.documentText &&
                        thread == other.thread && started == other.started && title == other.title &&
                        image == other.image && desktop == other.desktop && witness == other.witness;
                }
            }
            static volatile Identity active;
            static volatile Identity preview;
            internal static void Reset() { active = null; preview = null; }
            static string Evidence {
                get { var view = active; return IsolatedTest.Enabled ? IsolatedTest.Evidence :
                    (view != null && view.foreground ? "foreground-sampled" : "background-sampled"); }
            }
            static Exception Lost() {
                Reset();
                return InputInterrupted("BACKGROUND_SCOPE", _operationDispatched
                    ? "Window binding lost after dispatch. Effect uncertain. Stop without replay."
                    : "Window binding unavailable or expired. Confirm the authorized window and observe again.");
            }
            static string Desktop(uint thread) {
                string current = IsolatedTest.Name(Native.GetThreadDesktop(Native.GetCurrentThreadId()));
                if (current != IsolatedTest.Name(Native.GetThreadDesktop(thread))) throw Lost();
                if (IsolatedTest.Enabled) {
                    IsolatedTest.Check();
                    return current;
                }
                IntPtr input = Native.OpenInputDesktop(0, false, 1);
                if (input == IntPtr.Zero) throw Lost();
                try {
                    if (current != "Default" || IsolatedTest.Name(input) != current ||
                        !String.Equals(IsolatedTest.Name(IsolatedTest.GetProcessWindowStation()), "WinSta0",
                            StringComparison.OrdinalIgnoreCase)) throw Lost();
                    return current;
                } finally { Native.CloseDesktop(input); }
            }
            static Identity Sample(int hwnd, bool documentText, bool metadataOnly = false) {
                Panic.RequireNormalDesktop();
                CheckHumanInput();
                if (!metadataOnly || IsolatedTest.Enabled) ForegroundGuard.Check();
                try {
                    var h = new IntPtr(hwnd);
                    var view = new Identity { hwnd = hwnd, documentText = documentText };
                    uint owner, after;
                    view.thread = Native.GetWindowThreadProcessId(h, out owner);
                    if (owner == 0 || owner > Int32.MaxValue || view.thread == 0 ||
                        (IsolatedTest.Enabled && !IsolatedTest.Matches(hwnd, owner)) ||
                        h != GetAncestor(h, 2) || !Native.IsWindowVisible(h) || !Native.IsWindowEnabled(h) ||
                        Native.IsIconic(h) || !DesktopOwned || !Panic.CycleLit || !view.Current) throw Lost();
                    view.desktop = Desktop(view.thread);
                    if (!IsolatedTest.Enabled) {
                        IntPtr fg = Native.GetForegroundWindow(), root = GetAncestor(h, 3);
                        if (fg == IntPtr.Zero || root == IntPtr.Zero || GetAncestor(fg, 3) == IntPtr.Zero) throw Lost();
                        view.foreground = fg == h;
                        if (root == GetAncestor(fg, 3) && !(documentText && view.foreground)) throw Lost();
                    }
                    view.pid = (int)owner;
                    if (IsHostWindow(h) || view.pid == Process.GetCurrentProcess().Id) throw Lost();
                    view.image = ProcessImagePath(owner);
                    view.title = WinTitleOf(h);
                    if (String.IsNullOrWhiteSpace(view.image) || !Path.IsPathRooted(view.image) ||
                        String.IsNullOrWhiteSpace(view.title) || view.title.Length >= 511) throw Lost();
                    view.started = BoundStartTicks(owner).ToString(System.Globalization.CultureInfo.InvariantCulture);
                    view.witness = UiWindowWitness(h);
                    if (Native.GetWindowThreadProcessId(h, out after) != view.thread || after != owner ||
                        !view.Current) throw Lost();
                    return view;
                } catch { throw Lost(); }
            }
            internal static Dictionary<string,object> Observe(Dictionary<string,object> args) {
                bool metadataOnly = GetB(args, "preview", false);
                if (metadataOnly && IsolatedTest.DualRead) IsolatedTest.BeginPreview((int)args["hwnd"]);
                var view = Sample((int)args["hwnd"], GetB(args, "documentText", false), metadataOnly);
                var pending = preview;
                preview = null;
                if (view.documentText) {
                    // A title preview cannot authorize a UIA read. The human may
                    // click the consent card before the new input epoch is bound.
                    active = null;
                    UiTargets.Clear(); UiTargetKeys.Clear(); UiTargetOrder.Clear();
                    if (metadataOnly) {
                        view.token = Guid.NewGuid().ToString("N");
                        preview = view;
                        return Dict("hwnd", view.hwnd, "pid", view.pid, "title", view.title, "imagePath", view.image,
                            "desktop", view.desktop, "processStartTicks", view.started, "previewId", view.token,
                            "foreground", IsolatedTest.Enabled ? IsolatedTest.Evidence :
                            (view.foreground ? "foreground-sampled" : "background-sampled"));
                    }
                    if (pending == null || !Object.Equals(args["previewId"], pending.token) ||
                        !pending.MatchesPreview(view)) throw Lost();
                }
                Identity prior = active;
                if (prior != null && prior.Same(view)) view = prior; // no renewal
                else {
                    // An older element token must never work with the next binding.
                    UiTargets.Clear(); UiTargetKeys.Clear(); UiTargetOrder.Clear();
                    view.token = Guid.NewGuid().ToString("N");
                    active = view;
                }
                var result = Dict("hwnd", view.hwnd, "pid", view.pid, "title", view.title, "imagePath", view.image,
                    "desktop", view.desktop, "processStartTicks", view.started, "binding", view.token, "foreground", Evidence);
                if (view.documentText) {
                    result["previewId"] = pending.token;
                    result["cooperation"] = Panic.CooperationState();
                }
                return result;
            }
            internal static void Check(Dictionary<string,object> a = null) {
                var view = active;
                if (view == null || !view.Current || (a != null && (!Object.Equals(a["hwnd"], view.hwnd) ||
                    !Object.Equals(a["expectPid"], view.pid) || !Object.Equals(a["binding"], view.token))) ||
                    (a != null && view.documentText != GetB(a, "documentText", false)) ||
                    !view.Same(Sample(view.hwnd, view.documentText)) || active != view) throw Lost();
                ForegroundGuard.Check();
                CheckHumanInput();
            }
            internal static void Confirm(string op, Dictionary<string,object> a, Dictionary<string,object> data) {
                if (op == "windowBinding" && GetB(a, "preview", false)) {
                    var p = preview;
                    if (active != null || p == null || !p.Current || data == null || data.ContainsKey("binding") ||
                        !Object.Equals(data["previewId"], p.token) || !p.Same(Sample(p.hwnd, true, true))) throw Lost();
                    return;
                }
                Check(op == "windowBinding" ? null : a);
                if (data == null) return;
                var view = active;
                if (view == null || !view.Current) throw Lost();
                data["binding"] = view.token;
                data["foreground"] = Evidence;
                if (view.documentText && op == "uia") {
                    active = null;
                    if (IsolatedTest.DualRead) IsolatedTest.CompleteRead(view.hwnd, view.pid, data);
                }
            }
        }

        // Strict cycles and scoped window controls. Out-of-context events use the existing
        // control thread's message pump. No titles or input are captured here.
        internal static class ForegroundGuard
        {
            const uint Foreground = 3;
            delegate void Notice(IntPtr hook, uint id, IntPtr hwnd, int obj, int child, uint thread, uint time);
            [DllImport("user32.dll")]
            static extern IntPtr SetWinEventHook(uint first, uint last, IntPtr module, Notice callback, uint pid, uint tid, uint flags);
            [DllImport("user32.dll")]
            static extern bool UnhookWinEvent(IntPtr hook);
            static readonly Notice Handler = Changed;
            static IntPtr hook;
            static volatile bool ready;
            static readonly object sync = new object();
            static readonly ForegroundHistory history = new ForegroundHistory();
            internal static readonly bool Enabled = Environment.GetEnvironmentVariable("DSH_CU_STRICT_CYCLE") == "1";
            internal static void Install()
            {
                if (!Enabled) return;
                try { hook = SetWinEventHook(Foreground, Foreground, IntPtr.Zero, Handler, 0, 0, 0); }
                catch { hook = IntPtr.Zero; }
                ready = hook != IntPtr.Zero;
            }
            internal static void Remove()
            {
                ready = false;
                if (hook != IntPtr.Zero) UnhookWinEvent(hook);
                hook = IntPtr.Zero;
            }
            static void Changed(IntPtr unused, uint id, IntPtr hwnd, int obj, int child, uint thread, uint time)
            {
                if (IsolatedTest.Enabled) IsolatedTest.Invalidate();
                try { lock (sync) history.Notify(hwnd.ToInt64(), PidOf(hwnd)); }
                catch { lock (sync) history.Notify(0, 0); }
            }
            internal static void Reset()
            {
                if (BoundWindow.Enabled) BoundWindow.Reset();
                if (Enabled) lock (sync) history.Reset();
            }
            internal static bool Applies(string op, Dictionary<string, object> args)
            {
                // No control, UIA data or foreground lease is granted by the
                // metadata preview. Do not begin the read interval before consent.
                if (BoundWindow.Enabled && !IsolatedTest.Enabled && op == "windowBinding" &&
                    args != null && GetB(args, "preview", false)) return false;
                return Enabled && args != null && GetB(args, "__cycle", false) &&
                    (BoundWindow.Enabled ? BoundWindow.Applies(op) :
                        (op == "windows" || op == "uia" || op == "uiaAct" || op == "capture" || op == "ocr"));
            }
            internal static void Check()
            {
                if (!Enabled) return;
                if (IsolatedTest.Enabled) {
                    if (!ready || !Panic.CycleLit) IsolatedTest.Invalidate();
                    IsolatedTest.Check();
                    return;
                }
                lock (sync) {
                    IntPtr foreground = Native.GetForegroundWindow();
                    uint pid = PidOf(foreground);
                    bool ok = ready && Panic.CycleLit && foreground != IntPtr.Zero &&
                        Native.IsWindow(foreground) && Native.GetForegroundWindow() == foreground;
                    if (history.Check(foreground.ToInt64(), pid, ok)) return;
                }
                throw InputInterrupted("BACKGROUND_FOCUS", _operationDispatched
                    ? "Foreground changed or is unknown. Effect uncertain. Stop without replay."
                    : "Foreground changed or is unknown. Stop this cycle without further input.");
            }
        }

        // <<<FOREGROUND-HISTORY>>>
        internal sealed class ForegroundHistory
        {
            long window;
            uint process;
            bool failed;
            internal void Reset() { window = 0; process = 0; failed = false; }
            internal void Notify(long hwnd, uint pid)
            {
                if (window != 0 && (hwnd != window || pid != process)) failed = true;
            }
            internal bool Check(long hwnd, uint pid, bool ready)
            {
                if (!ready || hwnd == 0 || pid == 0) failed = true;
                if (window == 0 && !failed) { window = hwnd; process = pid; }
                Notify(hwnd, pid);
                return !failed;
            }
        }
        // <<<END-FOREGROUND-HISTORY>>>
        static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
        static int _reqId = 0;
        static readonly object OutLock = new object();   // responses AND unsolicited events share stdout
        static readonly DateTime Epoch = new DateTime(1970, 1, 1);

        // Position correction is diagnostic only. Deliberate physical takeover during
        // actual input yields; incidental mouse jitter and idle use do not pause the task.
        static int _positionCorrections;
        static string _dpiNote = "unset";
        static readonly HashSet<string> ObsOps = new HashSet<string>
        {
            "ping", "echoargs", "screens", "cursor", "capture", "ocr", "ocrImage", "annotate",
            "windows", "windowBinding", "uia", "uiaFromPoint", "uiaFocused", "waitForIdle", "clipRead",
            "selftest", "indicator", "waitStable", "waitChange", "focus", "frameSig", "probe"
        };

        static int Dist(POINT p, int x, int y) { return Math.Abs(p.X - x) + Math.Abs(p.Y - y); }

        static readonly HashSet<string> ActOps = new HashSet<string>
        {
            "move", "click", "drag", "scroll", "key", "type", "clipWrite",
            "activate", "windowOp", "calibrate", "selectRange", "uiaAct", "cuaPrepare"
        };
        static readonly object InputLock = new object();
        static readonly DesktopOwnershipLease DesktopLease = new DesktopOwnershipLease(DesktopOwnershipLease.DefaultPath());
        static bool _releaseDesktopPending;
        public static bool DesktopOwned { get { return DesktopLease.Owned; } }
        public static bool TryClaimDesktop(string owner)
        { string occupiedBy; return DesktopLease.TryAcquire(owner, out occupiedBy); }
        static void EnsureDesktopOwnership(string op)
        {
            // This operation only decodes an already supplied image in memory.
            if (op == "ocrImage") return;
            if (op == "ping" || op == "echoargs" || op == "keyClass" || op == "stuckPlan" || op == "probe") return;
            string occupiedBy;
            if (!DesktopLease.TryAcquire("native cycle: " + op, out occupiedBy))
            {
                var error = InputInterrupted("MACHINE_OWNED", "Another agent owns this desktop's computer-use cycle (" + occupiedBy + "). This operation was not dispatched; keep the task pending until that cycle releases control.");
                error.Data["outcome"] = "not-dispatched"; throw error;
            }
        }
        /// <summary>
        /// Is this request a PURE READ that must not take, replace or release the desktop lease?
        ///
        /// MEASURED IN 3.1.0: the `@` candidate list builds its inventory with
        /// `createAppInventory({cu}).list('', {refresh:true})`, which reaches `windows`. That read ran
        /// `EnsureDesktopOwnership("windows")`, so a query that only ENUMERATES windows acquired the
        /// lease, wrote `owner=native cycle: windows` to the owner file and held the handle — another
        /// conversation could then be refused the desktop by a call that never touched it.
        ///
        /// THREE CONDITIONS, ALL REQUIRED, and none of them can be produced by a caller:
        ///   * `__passiveRead` — written by the HOST (lib/core/index.js), which also DELETES it on
        ///     every ordinary call, so a tool argument of the same name cannot survive;
        ///   * `__cycle` STRICTLY false — a passive read never lights or arms the cycle, and a request
        ///     that asks for a cycle op is by definition not this one;
        ///   * the exact pure-enumeration shape of `windows` — its other modes (`feedbackHwnd`,
        ///     `inspectHwnd`, `appQuery`) take a target and keep the ordinary check.
        ///
        /// Anything else keeps the full ownership gate. This is an allowlist: a new op is never exempt
        /// by being forgotten here.
        /// </summary>
        static bool IsPassiveDesktopRead(string op, Dictionary<string, object> a)
        {
            if (a == null || !GetB(a, "__passiveRead", false)) return false;
            if (GetB(a, "__cycle", true)) return false;
            // `windows` is the ONLY op with a pure enumerating mode.
            if (op != "windows") return false;
            // Arguments are inspected, not trusted: the target-carrying forms are different modes.
            return !a.ContainsKey("feedbackHwnd") && !a.ContainsKey("inspectHwnd") && !a.ContainsKey("appQuery");
        }
        public static void ReleaseDesktopOwnership()
        {
            lock (InputLock)
            {
                _releaseDesktopPending = true;
                if (!_operationLive && OwnedUps.Count == 0) {
                    BackgroundWrite.ReleaseObservation();
                    DesktopLease.Dispose();
                    _releaseDesktopPending = false;
                }
            }
        }
        static readonly Dictionary<string, INPUT> OwnedUps = new Dictionary<string, INPUT>();
        public static int OwnedInputCount { get { lock (InputLock) { return OwnedUps.Count; } } }
        static readonly ConcurrentDictionary<int, bool> CancelledRequests = new ConcurrentDictionary<int, bool>();
        static long _cancelGeneration;
        public static void InvalidateActiveInput() { Interlocked.Increment(ref _cancelGeneration); }
        static long _operationCancelGeneration, _operationHumanRevision;
        static volatile bool _operationLive, _operationDispatched;
        static bool _operationActing;
        static string _lastAnnouncedSeries;
        // A selection notice covers only another selection. It never buys
        // a shorter notice or a grace exemption for a subsequent input.
        static bool _selectionOnlyNotice;
        // CONTINUOUS-OPERATION GRACE (human rule 2026-11-07): after one purple countdown the human
        // has been told to keep hands off. While operations keep arriving inside this sliding
        // window, the "do not intervene" state is CONTINUOUS, so no further countdown of any
        // duration is shown. Every dispatched mutation pushes the deadline forward, which is what
        // makes a real sequence exempt indefinitely; a gap longer than the window ends continuity
        // and the next action warns again. Wrap-safe comparison: both sides are TickCount deltas
        // bounded by the window itself.
        const int ReannounceGraceMs = 5000;
        static int _noReannounceUntil;
        static bool InReannounceGrace()
        {
            int deadline = _noReannounceUntil;
            int remaining = unchecked(deadline - Environment.TickCount);
            return deadline != 0 && remaining > 0 && remaining <= ReannounceGraceMs;
        }
        static void ExtendReannounceGrace()
        { _noReannounceUntil = unchecked(Environment.TickCount + ReannounceGraceMs); }
        /** Ends the continuity window. Called when the hands-off state itself ends (cycle release,
         *  calm, brake), because a later action then genuinely starts a new sequence. */
        public static void ResetReannounceGrace()
        { _noReannounceUntil = 0; }
        static long _announcedHumanRevision, _announcedInputEpoch, _preparedInputEpoch;
        static volatile int _activeRequestId, _lastCompletedRequestId;
        static volatile bool _boundMutation;
        // The seam is internal to the compiled program; no tool can replace it.
        internal static Func<INPUT[], uint> InputSender = delegate(INPUT[] inputs) {
            return Native.SendInput((uint)inputs.Length, inputs, InputCbSize);
        };
        internal static Func<IntPtr> PreparationForeground = delegate { return Native.GetForegroundWindow(); };
        internal static Func<IntPtr> InputForeground = delegate { return TopLevel(Native.GetForegroundWindow()); };
        internal static Func<IntPtr> InputPointReceiver = delegate {
            POINT p; return Native.GetCursorPos(out p) ? TopLevel(Native.WindowFromPoint(p)) : IntPtr.Zero;
        };
        internal static Func<IntPtr, bool> InputWindowExists = delegate(IntPtr h) { return Native.IsWindow(h); };
        internal static Func<IntPtr, uint> InputWindowPid = delegate(IntPtr h) { return PidOf(h); };
        [ThreadStatic] static Action _receiverCheck;
        sealed class ReceiverScope : IDisposable
        {
            readonly Action previous;
            public ReceiverScope(Action check) { previous = _receiverCheck; check(); _receiverCheck = check; }
            public void Dispose() { _receiverCheck = previous; }
        }
        static string InputReceiverProblem(long expected, uint expectedPid, bool exists, uint livePid, long actual)
        {
            if (expected == 0 || !exists || livePid != expectedPid) return "observed target disappeared or changed identity";
            if (actual != expected) return "input receiver changed from hwnd=" + expected + " to hwnd=" + actual;
            return null;
        }

        /// True when two windows belong to the SAME input family: the same window, another window
        /// of the same process, a descendant process's window (an embedded renderer), or a window
        /// owned/parented by the other. A modal dialog (Find/Replace, Save As, a browser file
        /// picker) is a DIFFERENT hwnd in the SAME process that takes the foreground while the
        /// operation it belongs to is still running — treating it as foreign made dialogs a
        /// keyboard black hole and blocked the screenshot that would have shown the question.
        public static bool SameInputFamily(IntPtr a, IntPtr b)
        {
            if (a == b) return true;
            if (a == IntPtr.Zero || b == IntPtr.Zero) return false;
            uint pa = PidOf(a), pb = PidOf(b);
            if (pa == 0 || pb == 0) return false;
            if (pa == pb) return true;
            if (ProcessDescendsFrom(unchecked((int)pb), unchecked((int)pa)) ||
                ProcessDescendsFrom(unchecked((int)pa), unchecked((int)pb))) return true;
            IntPtr x = b;
            for (int hop = 0; hop < 8 && x != IntPtr.Zero; hop++)
            {
                IntPtr owner = Native.GetWindow(x, 4);          // GW_OWNER
                if (owner == a) return true;
                IntPtr parent = Native.GetParent(x);
                if (parent == a) return true;
                x = owner != IntPtr.Zero ? owner : parent;
            }
            return false;
        }

        static IDisposable GuardReceiver(IntPtr expected, uint pid, bool keyboard)
        {
            return GuardWindowReceiver(expected, pid, keyboard, false);
        }

        static IDisposable GuardWindowReceiver(IntPtr expected, uint pid, bool keyboard, bool exactWindow)
        {
            return new ReceiverScope(delegate {
                IntPtr actual = exactWindow ? GetAncestor(Native.GetForegroundWindow(), 2) : keyboard ? InputForeground() : InputPointReceiver();
                string problem = InputReceiverProblem(expected.ToInt64(), pid, InputWindowExists(expected), InputWindowPid(expected), actual.ToInt64());
                if (problem != null)
                {
                    // Same-family foreground for KEYBOARD only: the dialog is where the keystrokes
                    // belong, so accept it and follow it. Mouse/point receivers keep the strict
                    // check — a click must land on the pixel's real owner, never be retargeted.
                    if (!exactWindow && keyboard && SameInputFamily(expected, TopLevel(actual))) { SetSticky(TopLevel(actual)); return; }
                    throw InputInterrupted("INPUT_TARGET_CHANGED", problem + ". Remaining input was refused; inspect any partial effect before retrying.");
                }
            });
        }

        static Exception InputInterrupted(string code, string message)
        {
            var error = new Exception(code + ": " + message);
            error.Data["code"] = code;
            error.Data["outcome"] = _operationDispatched ? "unknown" : "not-dispatched";
            return error;
        }
        public static void CheckHumanInput()
        {
            if (Panic.ExitRequested)
                throw InputInterrupted("CYCLE-ENDED", "Ctrl+Alt+Q requested exit; no further input will be sent for this operation.");
            if (Panic.PauseRequested)
                throw InputInterrupted("ABORTED", "Ctrl+Esc requested a manual pause; wait for manual recovery.");
            if (_operationLive && _operationCancelGeneration != Interlocked.Read(ref _cancelGeneration))
                throw InputInterrupted("INPUT_CANCELLED", "the owning tool was cancelled; no further input will be sent.");
            if (Panic.HumanActive || (_operationLive && _operationHumanRevision != Panic.HumanRevision))
                throw InputInterrupted("HUMAN_YIELD", "Temporary interruption only: the user currently owns input and the original task remains active. Wait locally until control returns after three quiet seconds, then immediately obtain fresh target evidence and continue the remaining authorized task. Do not abandon, cancel or declare completion; never replay a partial write.");
        }
        static void MarkMutation()
        {
            if (IsolatedTest.Enabled) ForegroundGuard.Check();
            Panic.Check("actuation"); BeginActuation(); CheckHumanInput();
            // The preparation notice can straddle the 60-second expiry.
            // Revalidate on the actual dispatch thread, including the UIA MTA.
            if (_boundMutation) BoundWindow.Check();
            _operationDispatched = true;
            // Every dispatched mutation slides the grace window: a continuous sequence therefore
            // stays exempt indefinitely, while a real pause lets the window lapse.
            ExtendReannounceGrace();
        }
        static void BeginActuation()
        {
            if (_operationActing) return;
            if (_operationLive && _preparedInputEpoch != Panic.InputEpoch)
                throw InputInterrupted("HUMAN_REOBSERVE", "The user changed the desktop before input began. No action was dispatched. Obtain fresh target evidence and continue the original task; this is a temporary checkpoint, not cancellation.");
            _operationActing = true;
            Panic.BeginActuation();
            CheckHumanInput();
            if (_operationLive && _preparedInputEpoch != Panic.InputEpoch)
                throw InputInterrupted("HUMAN_REOBSERVE", "The desktop changed at the input boundary. No action was dispatched. Read the current target and continue the pending task.");
        }
        static void EndActuationForReadback()
        {
            lock (InputLock)
            {
                // Nested selection/chord helpers may still own a modifier or button.
                // Keep their sequence protected until every accepted down is released.
                if (OwnedUps.Count != 0) return;
                _operationActing = false;
                Panic.EndActuation();
            }
        }
        static void RequireUnchangedInput()
        {
            if (_announcedInputEpoch == Panic.InputEpoch) return;
            _lastAnnouncedSeries = null;
            ResetReannounceGrace();
            throw InputInterrupted("HUMAN_REOBSERVE", "The user changed the desktop between actions. Obtain fresh target evidence and continue without replaying completed input.");
        }
        static void WaitForQuietInput(string op, long epoch, IntPtr foreground)
        {
            bool activation = op == "activate" || op == "launch" || op == "windowOp" || op == "focus";
            var timer = Stopwatch.StartNew();
            while (true) {
                Panic.Check(op); CheckHumanInput();
                int remaining = Panic.InputGapRemaining(activation);
                if (epoch != Panic.InputEpoch || foreground != PreparationForeground() ||
                    (remaining > 0 && timer.ElapsedMilliseconds >= 1000))
                    throw InputInterrupted("HUMAN_REOBSERVE", "Input or focus changed during preparation. No action was dispatched. Read the current target and continue.");
                if (remaining == 0) return;
                Thread.Sleep(Math.Min(remaining, 20));
            }
        }
        static bool IsSelectionNotice(string op, Dictionary<string, object> args)
        {
            object flag;
            return op == "cuaPrepare" && args != null && (!ForegroundGuard.Enabled || IsolatedTest.Enabled || BoundWindow.Enabled) &&
                args.TryGetValue("__cycle", out flag) && Object.Equals(flag, true) &&
                args.TryGetValue("selectionNotice", out flag) && Object.Equals(flag, true) &&
                args.TryGetValue("selection", out flag) && Object.Equals(flag, true) &&
                args.TryGetValue("activation", out flag) && Object.Equals(flag, true);
        }
        static bool IsRunningSelectionNotice(string op, Dictionary<string, object> args)
        {
            object value;
            return BoundWindow.Enabled && ForegroundGuard.Enabled && IsSelectionNotice(op, args) &&
                args.TryGetValue("selectionRunning", out value) && Object.Equals(value, true) &&
                args.TryGetValue("selectionMethod", out value) && Object.Equals(value, "getApp") &&
                IsolatedTest.Fields(args, "selection", "activation", "selectionNotice", "selectionRunning", "selectionMethod");
        }
        static void PrepareActuation(string op, Dictionary<string, object> request)
        {
            object raw;
            var args = request.TryGetValue("args", out raw) ? raw as Dictionary<string, object> : null;
            string series = args == null ? "" : GetS(args, "__inputSeries", "");
            bool selection = IsSelectionNotice(op, args);
            bool sameSeries = !string.IsNullOrEmpty(series) && series == _lastAnnouncedSeries &&
                _announcedHumanRevision == Panic.HumanRevision;
            if (sameSeries || InReannounceGrace())
            {
                RequireUnchangedInput();
                if (!_selectionOnlyNotice || selection) {
                    _preparedInputEpoch = _announcedInputEpoch; return;
                }
            }
            Panic.Check(op); CheckHumanInput();
            long inputEpoch = Panic.InputEpoch;
            IntPtr foreground = PreparationForeground();
            if (selection && IsRunningSelectionNotice(op, args)) Glow.PrepareRunningSelection();
            else if (selection) Glow.PrepareSelection();
            else Glow.Prepare(true);
            try
            {
                var startup = Stopwatch.StartNew();
                while (!Glow.PreparationVisible)
                {
                    Panic.Check(op); CheckHumanInput();
                    if (startup.ElapsedMilliseconds >= 5000) throw PreparationUnavailable("first-frame");
                    Glow.WaitForPreparationFrame(10);
                }
                var timer = Stopwatch.StartNew();
                while (timer.ElapsedMilliseconds < Glow.PreparationMs || !Glow.PreparationComplete)
                {
                    Panic.Check(op); CheckHumanInput();
                    if (timer.ElapsedMilliseconds >= 5000) throw PreparationUnavailable("countdown-frame");
                    int remaining = Glow.PreparationMs - (int)timer.ElapsedMilliseconds;
                    Glow.WaitForPreparationFrame(remaining > 0 ? Math.Min(25, remaining) : 10);
                }
                WaitForQuietInput(op == "cuaPrepare" && args != null && GetB(args, "activation", false)
                    ? "activate" : op, inputEpoch, foreground);
                _selectionOnlyNotice = selection;
                _lastAnnouncedSeries = series; _announcedHumanRevision = Panic.HumanRevision;
                _announcedInputEpoch = _preparedInputEpoch = inputEpoch;
                ExtendReannounceGrace();
            }
            finally { Glow.Prepare(false); }
        }
        static Exception PreparationUnavailable(string phase)
        {
            var health = Glow.Health();
            health["failurePhase"] = phase;
            var error = InputInterrupted("PREPARATION_UNAVAILABLE", "The preparation notice could not be displayed through completion; no input was dispatched. glowHealth=" + Json.Serialize(health));
            error.Data["glowHealth"] = health;
            return error;
        }
        public static bool CancelInput(int requestId)
        {
            return GetB(CancelInputStatus(requestId), "cancelled", false);
        }
        static Dictionary<string, object> CancelInputStatus(int requestId)
        {
            bool valid = requestId > 0;
            bool completed = valid && requestId <= _lastCompletedRequestId;
            if (valid && !completed) CancelledRequests[requestId] = true;
            bool active = valid && _activeRequestId == requestId;
            if (active) Interlocked.Increment(ref _cancelGeneration);
            bool cleanup = false; int owned = -1; string state = valid ? "input-lock-busy" : "invalid-request";
            // The reader must remain responsive even if SendInput/provider work
            // owns InputLock. Failure to obtain it is uncertainty, not clean-up.
            if (valid && Monitor.TryEnter(InputLock, 200)) {
                try {
                    // Never release a newer request's accepted input on behalf
                    // of an older cancellation.
                    if (_activeRequestId == requestId) ReleaseOwnedInputs();
                    owned = OwnedUps.Count;
                    cleanup = owned == 0;
                    state = cleanup ? "no-owned-input" : "owned-input-remains";
                } finally { Monitor.Exit(InputLock); }
            }
            return Dict("requestId", requestId, "cancelled", valid && !completed,
                "cleanupConfirmed", cleanup, "ownedInputCount", owned, "cleanupState", state,
                "workerGeneration", WorkerGeneration);
        }
        static string InputKey(INPUT input, out bool up, out INPUT release, out int physical)
        {
            release = input; up = false; physical = 0;
            if (input.type == Native.INPUT_KEYBOARD)
            {
                up = (input.u.ki.dwFlags & Native.KEYEVENTF_KEYUP) != 0;
                release.u.ki.dwFlags |= Native.KEYEVENTF_KEYUP;
                if ((input.u.ki.dwFlags & Native.KEYEVENTF_UNICODE) != 0) return "unicode:" + input.u.ki.wScan;
                physical = input.u.ki.wVk; return "key:" + physical;
            }
            if (input.type != Native.INPUT_MOUSE) return null;
            uint f = input.u.mi.dwFlags, downFlag = 0, upFlag = 0;
            if ((f & (Native.MOUSEEVENTF_LEFTDOWN | Native.MOUSEEVENTF_LEFTUP)) != 0)
            { physical = 1; downFlag = Native.MOUSEEVENTF_LEFTDOWN; upFlag = Native.MOUSEEVENTF_LEFTUP; }
            else if ((f & (Native.MOUSEEVENTF_RIGHTDOWN | Native.MOUSEEVENTF_RIGHTUP)) != 0)
            { physical = 2; downFlag = Native.MOUSEEVENTF_RIGHTDOWN; upFlag = Native.MOUSEEVENTF_RIGHTUP; }
            else if ((f & (Native.MOUSEEVENTF_MIDDLEDOWN | Native.MOUSEEVENTF_MIDDLEUP)) != 0)
            { physical = 4; downFlag = Native.MOUSEEVENTF_MIDDLEDOWN; upFlag = Native.MOUSEEVENTF_MIDDLEUP; }
            if (downFlag == 0) return null;
            up = (f & upFlag) != 0;
            release.u.mi.dwFlags = upFlag; release.u.mi.dx = release.u.mi.dy = 0;
            return "mouse:" + physical;
        }
        static uint SendTrackedInput(INPUT[] inputs)
        {
            lock (InputLock)
            {
                CheckHumanInput();
                // Never acquire Panic.SyncLock while owning InputLock: adopting a
                // cross-process STOP may hold SyncLock while releasing owned input.
                if (Panic.Engaged || Panic.Stopped || Panic.Exited)
                    throw InputInterrupted("ABORTED", "manual pause or exit owns the desktop; no further input will be sent.");
                BeginActuation();
                if (inputs.Length == 1)
                {
                    bool isUp; INPUT release; int physical;
                    string key = InputKey(inputs[0], out isUp, out release, out physical);
                    if (isUp && key != null && !OwnedUps.ContainsKey(key)) return 1;
                }
                if (_receiverCheck != null) _receiverCheck();
                CheckHumanInput();
                uint sent = InputSender(inputs);
                if (sent > 0) _operationDispatched = true;
                for (int i = 0; i < Math.Min(sent, inputs.Length); i++)
                {
                    bool isUp; INPUT release; int physical;
                    string key = InputKey(inputs[i], out isUp, out release, out physical);
                    if (key == null) continue;
                    if (isUp) OwnedUps.Remove(key); else OwnedUps[key] = release;
                }
                return sent;
            }
        }
        static uint ReleaseOwnedKey(string key)
        {
            INPUT input;
            if (!OwnedUps.TryGetValue(key, out input)) return 0;
            bool up; INPUT release; int physical;
            InputKey(input, out up, out release, out physical);
            // A physical down transfers this key/button to the user. Releasing it here
            // would terminate the user's own drag/chord. Their physical up will release it.
            if (physical != 0 && Panic.HumanHolds(physical)) { OwnedUps.Remove(key); return 0; }
            uint sent = InputSender(new INPUT[] { release });
            if (sent == 1) OwnedUps.Remove(key);
            return sent;
        }
        public static uint ReleaseOwnedInputs()
        {
            lock (InputLock)
            {
                uint sent = 0;
                foreach (string key in OwnedUps.Keys.Reverse().ToArray())
                    try { sent += ReleaseOwnedKey(key); } catch { }
                return sent;
            }
        }

        static readonly string AuditPath = ResolveAuditPath();

        static string ResolveAuditPath()
        {
            try
            {
                string env = Environment.GetEnvironmentVariable("DSH_COMPUTER_USE_AUDIT_LOG");
                if (!string.IsNullOrEmpty(env)) return env;
            }
            catch { }
            return Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "dsh-computer-use", "worker-audit.log");
        }

        static void AuditActuation(string reqLine, Dictionary<string, object> resp)
        {
            try
            {
                Dictionary<string, object> req = Json.Deserialize<Dictionary<string, object>>(reqLine);
                object o;
                string op = req != null && req.TryGetValue("op", out o) ? o as string : null;
                if (op == null || !ActOps.Contains(op)) return;
                object av;
                Dictionary<string, object> args = (req.TryGetValue("args", out av) && av is Dictionary<string, object>)
                    ? (Dictionary<string, object>)av : new Dictionary<string, object>();
                Dictionary<string, object> safe = new Dictionary<string, object>();
                foreach (KeyValuePair<string, object> kv in args)
                    safe[kv.Key] = (kv.Key == "text" && kv.Value != null)
                        ? ("<" + Convert.ToString(kv.Value).Length + " chars>") : kv.Value;
                bool ok = false; object okv;
                if (resp != null && resp.TryGetValue("ok", out okv)) { try { ok = Convert.ToBoolean(okv); } catch { } }
                string status = ok ? "ok"
                    : ("error=" + (resp != null && resp.ContainsKey("error") ? Convert.ToString(resp["error"]) : "?"));

                string dir = Path.GetDirectoryName(AuditPath);
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
                StringBuilder sb = new StringBuilder();
                sb.Append(DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff"));
                sb.Append('\t').Append(op);
                sb.Append('\t').Append(Json.Serialize(safe));
                sb.Append('\t').Append(status);
                sb.Append("\tpid=").Append(Process.GetCurrentProcess().Id);
                File.AppendAllText(AuditPath, sb.ToString() + Environment.NewLine, new UTF8Encoding(false));
            }
            catch { /* auditing must never break actuation */ }
        }

        /// Records that are not actuations — exits, brake changes, chord detections. Same file, same
        /// shape as AuditActuation on purpose: one `tail worker-audit.log` must answer "what happened
        /// at 01:17:44" with a line instead of a theory. (2026-09-13: the exit was the ONE state
        /// change the audit log did not carry, so the incident had to be reconstructed from a
        /// sentence on disk and two session transcripts.)
        public static void AuditRecord(string what, string detail)
        {
            try
            {
                string p = AuditPath;
                if (string.IsNullOrEmpty(p)) return;
                string dir = Path.GetDirectoryName(p);
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
                StringBuilder sb = new StringBuilder();
                sb.Append(DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff"));
                sb.Append('\t').Append(what);
                sb.Append('\t').Append(detail == null ? "" : detail.Replace("\t", " ").Replace("\r", " ").Replace("\n", " "));
                sb.Append("\tpid=").Append(Process.GetCurrentProcess().Id);
                File.AppendAllText(p, sb.ToString() + Environment.NewLine, new UTF8Encoding(false));
            }
            catch { /* an audit line must never break the brake */ }
        }

        /// Animated absolute move: the pointer visibly travels from wherever it
        /// is to (tx,ty) along an ease-in-out curve — the human can watch it.
        static void AnimatedMove(int tx, int ty, int durationMs)
        {
            POINT c; Native.GetCursorPos(out c);
            int dist = Dist(c, tx, ty);
            if (dist > 2)
            {
                int steps = Math.Max(6, Math.Min(40, dist / 18));
                if (durationMs < 60) durationMs = 60;
                int stepMs = Math.Max(4, durationMs / steps);
                Stopwatch sw = Stopwatch.StartNew();
                // THE SEQUENCE, not one step, is what is in flight: the light must stay blue across
                // the sleeps between steps (the measured 3823 ms move whose blue died at 1200 ms).
                Glow.InputBegin();
                try
                {
                    for (int i = 0; i < steps; i++)
                    {
                        double t = Math.Min(1.0, (double)sw.ElapsedMilliseconds / durationMs);
                        double e = t < 0.5 ? 2 * t * t : 1 - Math.Pow(-2 * t + 2, 2) / 2; // easeInOutQuad
                        int ix = c.X + (int)((tx - c.X) * e), iy = c.Y + (int)((ty - c.Y) * e);
                        int ax, ay; ToAbs(ix, iy, out ax, out ay);
                        SendMouse(Native.MOUSEEVENTF_MOVE | Native.MOUSEEVENTF_ABSOLUTE | Native.MOUSEEVENTF_VIRTUALDESK, ax, ay, 0);
                        Thread.Sleep(stepMs);
                    }
                }
                finally { Glow.InputEnd(); }
            }
            int fx, fy; ToAbs(tx, ty, out fx, out fy);
            SendMouse(Native.MOUSEEVENTF_MOVE | Native.MOUSEEVENTF_ABSOLUTE | Native.MOUSEEVENTF_VIRTUALDESK, fx, fy, 0);
        }

        internal static int StartWorker(string[] args)
        {
            if (BoundWindow.Enabled && !ForegroundGuard.Enabled) return 2;
            if (IsolatedTest.Enabled) {
                if (args.Length != 0) return 2;
                // Bind the only system input transport to a permanent refusal for
                // this worker, including any later cleanup or newly added input path.
                InputSender = delegate(INPUT[] inputs) {
                    throw NotDispatched("BACKGROUND_SCOPE", "System input is forbidden in private desktop tests.");
                };
            }
            // The cursor guardian owns only the temporary visual-hide lease. It
            // must never install input hooks, open a control cycle or emit worker
            // protocol messages into the parent's inherited output stream.
            if (args.Length > 0 && args[0] == "--pointer-guardian")
            {
                int ownerPid; long ownerStartTicks;
                if (args.Length != 4 || !Int32.TryParse(args[2], out ownerPid) ||
                    !Int64.TryParse(args[3], out ownerStartTicks)) return 2;
                return PointerVisibilityLease.GuardianMain(args[1], ownerPid, ownerStartTicks);
            }
            // DPI awareness first: it decides the coordinate space of everything below
            // (GetSystemMetrics, GetCursorPos, capture pixels, UIA rects AND the
            // interpretation of SendInput's absolute coordinates). Record which call won.
            try
            {
                if (Native.SetProcessDpiAwarenessContext(new IntPtr(-4))) _dpiNote = "PerMonitorV2";
                else if (Native.SetProcessDPIAware()) _dpiNote = "SystemAware(fallback)";
                else _dpiNote = "UNAWARE(CRITICAL: coordinates will be silently scaled)";
            }
            catch { _dpiNote = "UNAWARE(CRITICAL: SetProcessDpiAwarenessContext threw)"; }
            if (IsolatedTest.Enabled && !IsolatedTest.Initialize()) return 2;
            Panic.Init();   // install the human's emergency brake before doing anything else
            // The brake reports itself the moment it changes: an unsolicited NDJSON event on
            // stdout (no `id`, so it can never be confused with a reply). This is what makes
            // "you have been emergency-stopped" reach the model mid-turn instead of on the
            // human's next message.
            Panic.Changed = delegate(string kind, string why)
            {
                try
                {
                    // THE HINT MUST NOT NAME A KEY PRESS NOBODY MEASURED (2026-09-13, Codex review).
                    // It used to say "ABORTED by the human (ESC)" / "EXITED by the human (Ctrl+Alt+Q)"
                    // / else "the human resumed" — three claims about a human, on an event whose only
                    // witness is a detector, and `ask` fell into the `else` and was reported as a
                    // RESUME. The hint now reports the KIND and quotes the worker's own `why`, which
                    // is where a measured sentence like "Ctrl+Alt+Q chord detected ... (source=hook)"
                    // lives; the consumer can read the fields and draw no conclusion the worker did
                    // not record itself.
                    string hint;
                    string pauseId = Panic.EventPauseId(kind);
                    if (kind == "panic" && !string.IsNullOrEmpty(pauseId))
                        hint = "Agent temporary diagnostic pause. Inspect the current target, then use checked recover only if the blocker is resolved. Credential: " + pauseId;
                    else if (kind == "panic")
                        hint = "STOPPED (brake engaged). The machine is stopped: nothing that drives it runs " +
                               "until a human resumes with Ctrl+Alt+R. WRAP UP NOW: one short summary of what " +
                               "was interrupted and where things stand, then stop working and wait. Do not " +
                               "retry, do not call resume yourself. The worker's own record: " + why;
                    else if (kind == "exit")
                        hint = "SESSION OVER (the exit record stands). Stop immediately, do not continue the " +
                               "task, do not start anything new — and do not tell the human they pressed " +
                               "anything: this is what the worker measured: " + why;
                    else if (kind == "ask")
                        hint = "The agent asked the human a question; the machine is PAUSED inside a live cycle " +
                               "and the border is red. Question: " + why;
                    else if (kind == "resume")
                        hint = "Re-armed: a human pressed Ctrl+Alt+R (the worker notifies `resume` from Clear() " +
                               "alone) — working may continue from the break point.";
                    else if (kind == "secure")
                        hint = why == "active"
                            ? "The Windows secure desktop is up (a UAC prompt or the lock screen). Input dispatch is PAUSED — nothing you send will be dispatched until it closes. Tell the human a system dialog needs their answer; dispatch resumes automatically the moment the normal desktop returns, then simply retry the step."
                            : "The normal desktop is back. Input dispatch has resumed automatically — retry the interrupted step and continue the task.";
                    else
                        hint = "worker state change \"" + kind + "\": " + why;
                    WriteLine(Json.Serialize(Dict(
                        "event", kind,
                        "why", why,
                        "pauseId", pauseId,
                        "cooperation", Panic.CooperationState(),
                        "ts", NowMs(),
                        "hint", hint)));
                }
                catch { /* the brake must never break on reporting */ }
            };
            Json.MaxJsonLength = 64 << 20;
            // ADOPT A RECORD THIS PROCESS DID NOT WRITE (2026-09-13). Only the MONITOR threads used
            // to adopt the EXITED record, so a one-shot `worker.exe --op click` started with
            // _exited == false and would happily drive a machine the human had already ended — the
            // CheckOp gate was real but had nothing to gate. Adopting here — after the reporting
            // path is wired, before ANY op is handled — makes the record as authoritative for a
            // fresh process as for the resident one.
            Panic.SyncExitedFromFile();
            Console.InputEncoding = Encoding.UTF8;
            Console.OutputEncoding = Encoding.UTF8;
            // one-shot mode: worker.exe --op <op> [args-json] — no stdin needed
            // (debugging convenience and the sandbox smoke-test path)
            if (args.Length >= 2 && args[0] == "--op")
            {
                string oneshot = "{\"op\":" + Json.Serialize(args[1]) + ",\"args\":" + (args.Length >= 3 ? args[2] : "{}") + "}";
                Dictionary<string, object> resp;
                try { resp = Handle(oneshot); }
                catch (Exception ex) { resp = Err(ex); }
                if (!Panic.FinishOneShotControls())
                {
                    Program.AuditRecord("CONTROL-DRAIN-TIMEOUT", "one-shot control finalization exceeded 5s");
                    resp = Err("CONTROL-DRAIN-TIMEOUT: physical brake finalization could not be confirmed; verify STOP/EXITED before continuing.");
                }
                AuditActuation(oneshot, resp);
                WriteLine(Json.Serialize(resp));
                return 0;
            }
            Dictionary<string, object> hello = Dict(
                "event", "ready",
                "pid", Process.GetCurrentProcess().Id,
                "protocolVersion", ProtocolVersion, "workerGeneration", WorkerGeneration,
                "runtime", RuntimeIdentity(),
                // COLD-START STATE, REPORTED AS A FACT (cold-start bug, 2026-09-13): this process has
                // already adopted any STOP/EXITED record that was on disk before it existed, so the
                // core can start from the machine's real state instead of "not stopped" — the two
                // layers used to disagree about a machine braked before either of them started.
                "stopped", Panic.Stopped,
                "exited", Panic.Exited,
                "why", Panic.Why,
                "cooperation", Panic.CooperationState(),
                "virtualScreen", VirtualScreenDict(),
                "monitors", Native.GetSystemMetrics(Native.SM_CMONITORS));
            WriteLine(Json.Serialize(hello));
            var requests = new BlockingCollection<string>();
            var reader = new Thread(delegate() {
                try {
                    string incoming;
                    while ((incoming = Console.ReadLine()) != null)
                    {
                        try {
                            var parser = new JavaScriptSerializer();
                            var request = parser.Deserialize<Dictionary<string, object>>(incoming);
                            if (GetS(request, "op", "") == "cancelInput")
                            {
                                object argsValue;
                                var cancelArgs = request.TryGetValue("args", out argsValue) ? argsValue as Dictionary<string, object> : null;
                                var cancellation = CancelInputStatus(cancelArgs == null ? 0 : GetI(cancelArgs, "requestId", 0));
                                WriteLine(parser.Serialize(Dict("id", GetI(request, "id", 0), "ok", true,
                                    "data", cancellation)));
                                continue;
                            }
                        } catch { /* Main loop reports malformed requests in the normal format. */ }
                        requests.Add(incoming);
                    }
                } catch (IOException) { /* The hosting process closed its pipe. */ }
                finally { requests.CompleteAdding(); }
            });
            reader.IsBackground = true; reader.Name = "dsh-input-reader"; reader.Start();
            foreach (string line in requests.GetConsumingEnumerable())
            {
                if (string.IsNullOrWhiteSpace(line)) continue;
                int id = ++_reqId;
                Dictionary<string, object> resp;
                try { resp = Handle(line); }
                catch (Exception ex) { resp = Err(ex); }
                // Echo the CALLER's id when it supplied one.
                //
                // 2026-09-12: the old code always answered with our OWN counter (_reqId), while
                // the Node layer matches responses against ITS counter (this.seq). The two stay
                // in lockstep only while every written line is received. The moment one line is
                // written into a dead pipe — e.g. the user kills the worker, or a call times out
                // and the plugin respawns us — the counters desync: a fresh process restarts at 1
                // while the plugin is waiting for 30+. From then on EVERY call times out forever
                // and neither killing the worker nor recompiling can recover it; only a full host
                // restart can. Echoing the request id removes that failure mode completely.
                resp["id"] = RequestId(line, id);
                AuditActuation(line, resp);
                try { WriteLine(Json.Serialize(resp)); }
                catch (IOException) { break; } // Host exited while this response was in flight.
            }
            return FinishResident();
        }

        static int FinishResident()
        {
            ReleaseOwnedInputs();
            ReleaseDesktopOwnership();
            if (OwnedInputCount == 0 && !DesktopOwned) return 0;
            AuditRecord("SHUTDOWN-UNCONFIRMED", "ownedInputCount=" + OwnedInputCount + "; desktopOwned=" + DesktopOwned);
            return 1;
        }

        static object RequestId(string line, int fallback)
        {
            try
            {
                Dictionary<string, object> req = Json.Deserialize<Dictionary<string, object>>(line);
                object v;
                if (req != null && req.TryGetValue("id", out v) && v != null) return v;
            }
            catch { }
            return fallback;
        }

        static Dictionary<string, object> Handle(string line)
        {
            var request = Json.Deserialize<Dictionary<string, object>>(line);
            string op = GetS(request, "op", "");
            object rawArgs;
            var args = request.TryGetValue("args", out rawArgs) ? rawArgs as Dictionary<string, object> : null;
            if (!BoundWindow.Allowed(op, args)) {
                if (IsolatedTest.DualRead) IsolatedTest.Invalidate();
                throw NotDispatched("BACKGROUND_SCOPE", "Invalid window binding request.");
            }
            bool isolated = IsolatedTest.Enabled && op != "ping" && op != "abort" && op != "calm" && op != "panic" && op != "exit";
            if (isolated && !IsolatedTest.Allowed(op, args)) {
                if (IsolatedTest.DualRead) IsolatedTest.Invalidate();
                throw NotDispatched("BACKGROUND_SCOPE", "Operation outside private desktop test scope.");
            }
            bool input = ActOps.Contains(op) || op == "shiftClick" || op == "selftest" ||
                (op == "focus" && args != null && GetB(args, "refocus", false));
            bool dryInput = input && args != null && GetB(args, "dryRun", false);
            // Only the coordinate click probe has a native read-only implementation.
            // No other input may use the flag to skip the controls and then dispatch.
            if (dryInput && (op != "click" || !args.ContainsKey("x") || !args.ContainsKey("y")))
                return Err("UNSUPPORTED_DRY_RUN: native input simulation requires a click with x and y; no input was dispatched.");
            // A pure window enumeration neither takes, replaces nor releases the desktop lease: it is
            // the `@` candidate list, which must stay silent on a machine someone else is driving.
            if (!IsPassiveDesktopRead(op, args)) EnsureDesktopOwnership(op);
            int requestId = GetI(request, "id", 0);
            bool ignored;
            _activeRequestId = requestId;
            _operationHumanRevision = Panic.HumanRevision;
            _operationCancelGeneration = Interlocked.Read(ref _cancelGeneration);
            _operationDispatched = false; _operationLive = input;
            _boundMutation = BoundWindow.Enabled && op == "uiaAct";
            bool scopedCycle = false;
            try
            {
                if (CancelledRequests.TryRemove(requestId, out ignored))
                    throw InputInterrupted("INPUT_CANCELLED", "cancelled before dispatch.");
                if (input) CheckHumanInput();
                string pauseId = Panic.TemporaryPauseId;
                if (isolated) IsolatedTest.Check();
                Dictionary<string, object> result;
                try { result = HandleCore(line, input, dryInput, ref scopedCycle); }
                catch {
                    if (BoundWindow.Applies(op)) BoundWindow.Reset();
                    throw;
                }
                finally { if (isolated) IsolatedTest.Check(); }
                if (ForegroundGuard.Applies(op, args)) ForegroundGuard.Check();
                if (BoundWindow.Applies(op))
                    BoundWindow.Confirm(op, args, GetB(result, "ok", false) ? (Dictionary<string,object>)result["data"] : null);
                if (isolated && op == "uia" && GetB(result, "ok", false))
                    ((Dictionary<string,object>)result["data"])["foreground"] = IsolatedTest.Evidence;
                if (input) CheckHumanInput();
                if (!string.IsNullOrEmpty(pauseId) && GetB(result, "ok", false) &&
                    (op == "windows" || op == "uia" || op == "uiaFromPoint" || op == "uiaFocused" || op == "capture"))
                    Panic.ObserveTemporary(pauseId);
                return result;
            }
            finally
            {
                _boundMutation = false;
                if (input)
                {
                    try { ReleaseOwnedInputs(); }
                    finally { _operationActing = false; Panic.EndActuation(); Glow.Prepare(false); }
                }
                _operationLive = false; _activeRequestId = 0;
                if (scopedCycle) Panic.TryEndCycle();
                if (_releaseDesktopPending) ReleaseDesktopOwnership();
                _lastCompletedRequestId = Math.Max(_lastCompletedRequestId, requestId);
                CancelledRequests.TryRemove(requestId, out ignored);
            }
        }

        static Dictionary<string, object> HandleCore(string line, bool input, bool dryInput, ref bool scopedCycle)
        {
            Dictionary<string, object> req;
            try { req = Json.Deserialize<Dictionary<string, object>>(line); }
            catch { return Err("bad json"); }
            object o; object av;
            string op = req.TryGetValue("op", out o) ? o as string : null;
            Dictionary<string, object> a = (req.TryGetValue("args", out av) && av is Dictionary<string, object>) ? (Dictionary<string, object>)av : new Dictionary<string, object>();
            // Host-driving debug gates travel WITH the request (lib/host-debug.js): gate 1 = the
            // calling conversation is danger-full-access, gate 2 = debug mode was enabled by hand.
            _requestHostDebug = GetB(a, "__hostDebug", false);
            _requestHostFull = GetB(a, "__hostFull", false);
            bool cycleOp = GetB(a, "__cycle", false) && op != null &&
                op != "abort" && op != "ping" && op != "echoargs" && op != "ocrImage" &&
                op != "probe" && op != "keyClass" && op != "stuckPlan" &&
                op != "indicator" && op != "calm" && op != "panic" && op != "resume" && op != "recover" &&
                // ... AND THE CYCLE HAS TO BE ALIVE TO BE LIT (2026-09-13). "Lit by any call" is how
                // a DEAD cycle came back as a cyan breathing border: after Ctrl+Alt+Q ended the
                // session, the next observation call (`computer_state`) satisfied this gate, armed
                // the monitors and latched the cyan light — so the human watched "监听中" breathe
                // while every driving op was refused and the agent told them THEY had pressed the
                // key. A dead cycle drives nothing and shows nothing; the plugin's turn-boundary
                // `resume` clears the latch first, and then this gate works again.
                !Panic.Exited;
            if (cycleOp)
            {
                // Atomically "is the cycle live AND light it" — never a check here and a write there.
                // A false return means a Ctrl+Alt+Q ended the cycle between the gate above and this
                // point: nothing is lit, nothing is armed, and the record on disk stands (CheckOp
                // below then refuses any driving op with the worker's own CYCLE-ENDED message).
                Panic.TryLightCycle(GetI(a, "thinkMs", 0));
            }

            // Emergency stop gates EVERY op, not only actuation: the session is over until a
            // human re-arms it (CheckOp's allowlist keeps the health probe and re-arm alive).
            // Emergency stop gates EVERY op that could drive the machine; a DRY RUN drives nothing
            // and is therefore treated as the observation it really is.
            Panic.CheckOp(dryInput ? "probe" : op);
            if (ForegroundGuard.Applies(op, a)) {
                Panic.RequireControlHooks();
                ForegroundGuard.Check();
                if (BoundWindow.Enabled && op != "windowBinding") BoundWindow.Check(a);
            }

                if (input && !dryInput)
                {
                    // Direct native input (including --op) has no JS cycle signature.
                    // Arm physical controls before the purple cue and release this scope
                    // when the request ends. A human pause or exit retains its own latch.
                    if (!Panic.CycleLit)
                    {
                        scopedCycle = Panic.TryLightCycle(0);
                        if (!scopedCycle) Panic.Check(op);
                    }
                    Panic.RequireControlHooks();
                    Panic.RequireNormalDesktop();
                    PrepareActuation(op, req);
                }

            switch (op)
            {
                // THE QUESTION PATH IS TWO OPS NOW (merge-design.md §2.3): `beginAsk` engages the
                // brake and returns at once, `endAsk` releases it (or keeps it, when the human chose
                // ①). The old one-shot `ask` op — which HELD this single-threaded op loop for the
                // whole 60 s window and could be killed by a caller timeout while still holding the
                // brake — is gone, and G1 asserts that no `case "ask"` comes back.
                // The official provider performs the operation. Only claim the shared
                // lease, arm the emergency controls and present the usual warning here.
                // A selection may open a DSH consent dialog. Keep the human free to
                // answer it, while the manual brake and exit hooks remain armed.
                case "cuaPrepare":
                    Panic.Check(op); CheckHumanInput();
                    if (!DesktopOwned || !Panic.CycleLit || _preparedInputEpoch != Panic.InputEpoch)
                        throw InputInterrupted("HUMAN_REOBSERVE", "Control changed before the CUA operation.");
                    SceneControl.SetHolding(!GetB(a, "selection", false));
                    return Ok(Dict("ready", true, "desktopOwned", DesktopOwned, "inputEpoch", Panic.InputEpoch));
                case "beginAsk": return Ok(BeginAskOp(a));
                case "endAsk": return Ok(EndAskOp(a));
                case "exit": return Ok(ExitOp(a));
                case "ping": return Ok(Dict("pong", true, "cooperation", Panic.CooperationState(), "glowHealth", Glow.Health()));
                // TEST SEAM (D, 2026-09-13). A fixture may not re-implement the rule it measures, so
                // this op drives the PRODUCTION transition (Panic.ClassifyAndTrackKey — the same
                // function the low-level hook calls) with explicit evidence: ours / injected / vk.
                // args: {reset:true} | {vk:17, down:true, up:false, ours:false, injected:true}
                // Returns whether the event counts as the HUMAN's, plus the resulting modifier track.
                // Nothing is lit, armed, written to disk or sent to the OS; no real key is touched.
                case "keyClass":                {
                    if (GetB(a, "reset", false)) { Panic.ResetHumanTrack(); return Ok(Dict("reset", true)); }
                    uint vk = (uint)GetI(a, "vk", 0);
                    bool ours = GetB(a, "ours", false);
                    bool injected = GetB(a, "injected", false);
                    bool human = Panic.ClassifyAndTrackKey(
                        vk, GetB(a, "down", true), GetB(a, "up", false),
                        ours ? Panic.OwnMagic : IntPtr.Zero,
                        injected ? Native.LLKHF_INJECTED : 0u);
                    return Ok(Dict("human", human, "trackedCtrl", Panic.HumanCtrlDown, "trackedAlt", Panic.HumanAltDown));
                }
                // TEST SEAM (ReleaseStuck bug, 2026-09-13): the PLAN the stuck-release would execute
                // for an explicit down-set, through the SAME decision function ReleaseStuck() uses.
                // Sends nothing, so the positive case (a held button/combo IS released) can be measured
                // without pressing anything on a live desktop; `{"live":true}` reports the current one.
                case "stuckPlan":
                {
                    List<string> plan;
                    if (GetB(a, "live", false))
                    {
                        plan = Panic.StuckPlanForLive();
                    }
                    else
                    {
                        List<int> downNow = new List<int>();
                        object dv;
                        if (a.TryGetValue("down", out dv) && dv != null)
                        {
                            // Tolerant on purpose: this is a test seam, and a parser detail (list vs
                            // array vs a comma-separated string) must not silently produce an EMPTY
                            // down-set — that would read as "nothing is held" and hide a real plan.
                            System.Collections.IEnumerable seq = dv as System.Collections.IEnumerable;
                            if (seq != null && !(dv is string))
                            {
                                foreach (object dvItem in seq) { try { downNow.Add(Convert.ToInt32(dvItem)); } catch { } }
                            }
                            else
                            {
                                foreach (string part in Convert.ToString(dv).Split(','))
                                {
                                    int n; if (int.TryParse(part.Trim(), out n)) downNow.Add(n);
                                }
                            }
                        }
                        plan = Panic.StuckPlanFor(delegate(int vk) { return downNow.Contains(vk); });
                    }
                    return Ok(Dict("plan", plan, "inserted", Panic.StuckInserted, "note",
                        "plan = which releases the decision justifies; inserted = events the OS actually took"));
                }
                case "echoargs": // debug: return parsed args + runtime types
                {
                    Dictionary<string, object> t = new Dictionary<string, object>();
                    foreach (KeyValuePair<string, object> kv in a)
                        t[kv.Key] = kv.Value == null ? "<null>" : kv.Value.GetType().FullName;
                    return Ok(Dict("args", a, "types", t));
                }
                case "screens": return Ok(VirtualScreenDict());
                case "cursor": POINT cp; Native.GetCursorPos(out cp); return Ok(PtDict(cp.X, cp.Y));
                case "capture": return Ok(Capture(a));
                case "ocr": return Ok(Ocr(a));
                case "ocrImage": return Ok(OcrImage(a));
                case "annotate": return Ok(Annotate(a));
                case "move": FailsafeCheck(a); return Ok(Move(a));
                case "click": FailsafeCheck(a); return Ok(Click(a));
                case "drag": FailsafeCheck(a); return Ok(Drag(a));
                case "scroll": FailsafeCheck(a); return Ok(Scroll(a));
                case "key": FailsafeCheck(a); return Ok(Key(a));
                case "type": FailsafeCheck(a); return Ok(Type(a));
                case "clipRead": return Ok(ClipRead(a));
                case "clipWrite": FailsafeCheck(a); return Ok(ClipWrite(a));
                case "launch": FailsafeCheck(a); return Ok(Launch(a));
                case "focusField": FailsafeCheck(a); return Ok(FocusField(a));
                case "windows": return Ok(Windows(a));
                case "activate": FailsafeCheck(a); return Ok(Activate(a));
                case "windowOp": FailsafeCheck(a); return Ok(WindowOp(a));
                case "windowBinding": return Ok(BoundWindow.Observe(a));
                case "uia": return Ok(Uia(a));
                case "uiaFromPoint": return Ok(UiaFromPoint(a));
                // The general ground-truth question, available as its own op:
                //   probe {}                      -> who owns the pixels / who has focus
                //   probe {"what":"focus"}        -> who would receive a keystroke, and can it hold text
                //   probe {"what":"window","hwnd":N} -> one window's full state (covered? off-screen? hung?)
                case "probe":
                {
                    string what = GetS(a, "what", "point");
                    Dictionary<string, object> pr = what == "glow" ? Dict() : what == "focus" ? ProbeFocus()
                        : (what == "window" ? WinBrief(FindHwnd(a)) : ProbePoint(GetI(a, "x", 0), GetI(a, "y", 0)));
                    pr["glowHealth"] = Glow.Health();
                    // The state machine as a FACT, in the one op that exists to answer "what is
                    // actually true right now". Read-only, so asking never changes the answer.
                    pr["cycle"] = Dict(
                        "cycleLit", Panic.CycleLit,
                        "armed", Panic.Armed,
                        "secureDesktop", Panic.SecureDesktopActive,
                        "engaged", Panic.Engaged,
                        "stopped", Panic.Stopped,
                        "exited", Panic.Exited,
                        "why", Panic.Why,
                        // ... and the RECORD behind that flag: who wrote it, when, on what evidence.
                        // A bare boolean was what let a stale record pass for a fresh human action.
                        "exitSource", Panic.ExitSource,
                        "exitAt", Panic.ExitAt,
                        "exitEvidence", Panic.ExitEvidence);
                    // The INDICATOR as a fact too: which of its states is on screen, and the text it
                    // is showing. "0 idle | 1 acting | 2 flash | 3 thinking | 4 PAUSED | 5 ASKING".
                    pr["glow"] = Dict(
                        "want", Glow.Want,
                        // Is a real injection sequence in flight RIGHT NOW? The ACTING light is driven
                        // by the actual action scope, so both are reported as observable facts.
                        "injecting", Glow.Injecting,
                        "acting", Glow.Acting, "holding", Glow.Holding, "preparing", Glow.Preparing, "preparationMs", Glow.PreparationMs,
                        "title", Glow.ShownTitle == null ? "" : Glow.ShownTitle);
                    // EVENTS THE OS ACTUALLY INSERTED (not the plan): 0 after a plain pause with
                    // nothing held is the observable form of "no ghost right-click / Alt menu".
                    pr["stuckInserted"] = Panic.StuckInserted;
                    pr["stuckPlanNow"] = Panic.StuckPlanForLive();   // the DECISION, explicitly a plan
                    return Ok(pr);
                }
                case "uiaAct": return Ok(UiaAct(a));
                case "uiaFocused": return Ok(UiaFocused());
                case "waitForIdle": return Ok(WaitForIdle(a));
                case "selftest": return Ok(SelfTest(a));
                case "indicator": return Ok(Indicator(a));
                // "the agent has stopped driving": cut the border INSTANTLY — no ease-out — exactly
                // like the emergency brake. Called when the agent's turn ends, so a lingering blue
                // border can never claim the machine is still being driven after control stopped.
                case "calm":
                    if (!Panic.TryEndCycle())
                        return Ok(Dict("released", false, "reason", "A pause, question, handoff, pending control transition or unreleased input still owns this cycle.",
                            "ownedInputCount", Program.OwnedInputCount, "desktopOwned", Program.DesktopOwned, "cooperation", Panic.CooperationState()));
                    return Ok(Dict("released", true, "indicator", "off", "hard", true,
                        "ownedInputCount", Program.OwnedInputCount, "desktopOwned", Program.DesktopOwned));
                case "focus":
                    if (IsolatedTest.Enabled) {
                        IntPtr actual = Native.GetForegroundWindow();
                        if (actual != IntPtr.Zero) IsolatedTest.Invalidate();
                        IsolatedTest.Check();
                        return Ok(Dict("hwnd", actual.ToInt64(), "expected", IsolatedTest.Window.ToInt64(),
                            "match", actual == IsolatedTest.Window, "foreground", IsolatedTest.Evidence));
                    }
                    return Ok(FocusReport(a, GetB(a, "refocus", false)));
                case "frameSig": return Ok(FrameSigOp(a));
                // `source=agent` (not "unknown"): this op exists ONLY for the agent's own `stop`, and a
                // record that cannot name its own witness is the thing this whole change set is
                // fixing (nit found by verify2).
                case "panic": Panic.Engage(GetS(a, "why", "manual panic op"), GetB(a, "temporary", false), "agent", ""); return Ok(Dict("engaged", Panic.Engaged, "cycleLit", Panic.CycleLit, "why", Panic.Why, "pauseId", Panic.TemporaryPauseId));
                case "recover": return Ok(Panic.RecoverTemporary(GetS(a, "pauseId", "")));
                // The PLUGIN (never the human) opens a new cycle here: it sends this once per agent
                // turn, at the turn boundary. This is the ONLY path that can un-latch Ctrl+Alt+Q,
                // which is what makes "a dead cycle comes back only in a NEW session" true instead
                // of hopeful. It deliberately does NOT release a pause — Ctrl+Alt+R is the human's
                // revive key, and a new turn must never silently undo the brake they raised.
                case "resume":
                    // The expected exit record rides along so the comparison and the clear happen in
                    // ONE critical section with Exit()'s write (see AgentCalling): an older resume
                    // cannot clear a newer Ctrl+Alt+Q.
                    if (!Panic.AgentCalling(GetS(a, "expectExit", null)))
                        return Err("RESUME-REFUSED: " + (Panic.LastResumeError.Length > 0
                            ? Panic.LastResumeError
                            : "the exit record changed while this cycle was being opened") +
                            ". Nothing was cleared and the session is over: do not retry, do not tell the human they pressed anything.");
                    if (!Panic.Engaged) Glow.Kill();
                    return Ok(Dict("engaged", Panic.Engaged, "cycleOpen", true));
                case "waitStable": return Ok(WaitStable(a));
                case "waitChange": return Ok(WaitChange(a));
                case "selectRange": FailsafeCheck(a); return Ok(SelectRange(a));
                case "shiftClick": FailsafeCheck(a); return Ok(ShiftClick(a));
                case "calibrate": FailsafeCheck(a); return Ok(Calibrate(a));
                case "abort": Environment.Exit(FinishResident()); return Ok(null);
                default: return Err("unknown op: " + op);
            }
        }

        // ---------- screen ----------
        static Dictionary<string, object> VirtualScreenDict()
        {
            return Dict(
                "x", Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN),
                "y", Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN),
                "width", Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN),
                "height", Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN));
        }

        static long NowMs() { return (long)(DateTime.UtcNow - Epoch).TotalMilliseconds; }

        // ---------- OCR: text WITH bounding boxes, straight from the worker ----------
        // Zero-UIA apps (WeChat incident 2026-11-04) burned one screenshot per decision because
        // finding "傳送" or a contact name meant reading pixels with model vision. Windows' inbox
        // OCR (Windows.Media.Ocr — ships with the OS, zero external dependencies) returns text
        // with per-word rectangles, so the model can locate controls BY NAME and spend vision
        // only where looks actually matter. Coordinates are ABSOLUTE screen pixels (region origin
        // added), ready for computer_click without further math.
        static OcrEngine _ocrEngine;
        static string _ocrLanguage;
        static void RequireOcrEngine()
        {
            if (_ocrEngine == null)
            {
                _ocrEngine = OcrEngine.TryCreateFromUserProfileLanguages();
                if (_ocrEngine != null) _ocrLanguage = _ocrEngine.RecognizerLanguage.LanguageTag;
            }
            if (_ocrEngine == null)
                throw new Exception("OCR_UNAVAILABLE: no OCR recognizer language is installed on this machine. " +
                    "Install one (Settings > Time & language > Language > add a language with 'Text recognition') " +
                    "or inspect the authorized image directly.");
        }

        // Official CUA supplies a window screenshot. Never open a path, request another
        // capture, read desktop geometry, or treat image coordinates as screen points.
        static Dictionary<string, object> OcrImage(Dictionary<string, object> a)
        {
            const int maxBytes = 8 * 1024 * 1024;
            foreach (string key in a.Keys)
                if (key != "image" && key != "width" && key != "height" && !key.StartsWith("__", StringComparison.Ordinal))
                    throw new Exception("OCR_IMAGE_ARGUMENTS: expected image, width and height only.");
            object image, width, height;
            if (!a.TryGetValue("width", out width) || !(width is int) ||
                !a.TryGetValue("height", out height) || !(height is int))
                throw new Exception("OCR_IMAGE_SIZE: expected integer pixel dimensions.");
            int w = (int)width, h = (int)height;
            if (w <= 0 || h <= 0 || (long)w*h > 16L*1024*1024 || Math.Max(w, h) > OcrEngine.MaxImageDimension)
                throw new Exception("OCR_IMAGE_SIZE: image exceeds 16M pixels or the Windows OCR dimension limit.");
            string encoded = a.TryGetValue("image", out image) ? image as string : null;
            if (String.IsNullOrEmpty(encoded) || encoded.Length > ((maxBytes + 2) / 3) * 4 || encoded.Length % 4 != 0)
                throw new Exception("OCR_IMAGE_DATA: expected base64 with a decoded size of at most 8 MiB.");
            byte[] bytes;
            try { bytes = Convert.FromBase64String(encoded); }
            catch (FormatException) { throw new Exception("OCR_IMAGE_DATA: invalid base64."); }
            if (bytes.Length > maxBytes)
                throw new Exception("OCR_IMAGE_DATA: decoded image exceeds 8 MiB.");
            bool png = bytes.Length >= 8 && bytes[0] == 137 && bytes[1] == 80 && bytes[2] == 78 && bytes[3] == 71 &&
                bytes[4] == 13 && bytes[5] == 10 && bytes[6] == 26 && bytes[7] == 10;
            bool jpeg = bytes.Length >= 3 && bytes[0] == 255 && bytes[1] == 216 && bytes[2] == 255;
            if (!png && !jpeg) throw new Exception("OCR_IMAGE_FORMAT: only PNG and JPEG screenshots are supported.");
            byte[] pixels;
            using (var stream = new Windows.Storage.Streams.InMemoryRandomAccessStream())
            {
                // Pin the codec and inspect its dimensions before allocating a decoded frame.
                // Ignore EXIF rotation so the coordinates still address the provider's pixels.
                var written = stream.WriteAsync(WindowsRuntimeBufferExtensions.AsBuffer(bytes)).AsTask().GetAwaiter().GetResult();
                if (written != bytes.Length) throw new Exception("OCR_IMAGE_DATA: incomplete image.");
                stream.Seek(0);
                BitmapDecoder decoder;
                try {
                    decoder = BitmapDecoder.CreateAsync(png ? BitmapDecoder.PngDecoderId : BitmapDecoder.JpegDecoderId, stream)
                        .AsTask().GetAwaiter().GetResult();
                } catch (Exception) { throw new Exception("OCR_IMAGE_DATA: cannot decode the screenshot header."); }
                if (decoder.FrameCount != 1 || decoder.PixelWidth != w || decoder.PixelHeight != h)
                    throw new Exception("OCR_IMAGE_SIZE: expected one frame matching the supplied dimensions.");
                try {
                    pixels = decoder.GetPixelDataAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Ignore, new BitmapTransform(),
                        ExifOrientationMode.IgnoreExifOrientation, ColorManagementMode.DoNotColorManage)
                        .AsTask().GetAwaiter().GetResult().DetachPixelData();
                } catch (Exception) { throw new Exception("OCR_IMAGE_DATA: cannot decode the screenshot pixels."); }
            }
            if (pixels.Length != w*h*4) throw new Exception("OCR_IMAGE_SIZE: unexpected pixel buffer length.");
            RequireOcrEngine();
            return RecognizePixels(pixels, 0, 0, w, h, 0);
        }

        static Dictionary<string, object> Ocr(Dictionary<string, object> a)
        {
            IntPtr window = new IntPtr(GetI(a, "hwnd", 0));
            ValidateCaptureTarget(a, window);
            RequireOcrEngine();
            if (window != IntPtr.Zero) return WindowOcr(a, window);
            int vx = Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN);
            int vy = Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN);
            int vw = Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN);
            int vh = Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN);
            int x = GetI(a, "x", vx), y = GetI(a, "y", vy);
            int w = GetI(a, "width", vw), h = GetI(a, "height", vh);
            if (GetB(a, "clamp", true))
            {
                int x2 = Math.Max(x, vx), y2 = Math.Max(y, vy);
                int x3 = (int)Math.Min((long)x + w, (long)vx + vw), y3 = (int)Math.Min((long)y + h, (long)vy + vh);
                if (x3 <= x2 || y3 <= y2) throw new Exception("region outside virtual desktop");
                x = x2; y = y2; w = x3 - x2; h = y3 - y2;
            }
            // OCR cost scales with pixels; one decision never needs more than 16M of them.
            if ((long)w * h > 16L * 1024 * 1024)
                throw new Exception("OCR region exceeds 16M pixels (" + w + "x" + h + "); crop tighter.");
            byte[] bgra = new byte[w * h * 4];
            IntPtr screen = IntPtr.Zero, mem = IntPtr.Zero, dib = IntPtr.Zero, oldBmp = IntPtr.Zero;
            try
            {
                screen = Native.GetDC(IntPtr.Zero);
                mem = Native.CreateCompatibleDC(screen);
                Native.BITMAPINFO bmi = new Native.BITMAPINFO();
                bmi.bmiHeader.biSize = (uint)Marshal.SizeOf(typeof(Native.BITMAPINFOHEADER));
                bmi.bmiHeader.biWidth = w; bmi.bmiHeader.biHeight = -h;   // top-down
                bmi.bmiHeader.biPlanes = 1; bmi.bmiHeader.biBitCount = 32;
                bmi.bmiHeader.biCompression = 0;
                IntPtr bits;
                dib = Native.CreateDIBSection(screen, ref bmi, 0, out bits, IntPtr.Zero, 0);
                if (dib == IntPtr.Zero) throw new Exception("OCR: CreateDIBSection failed");
                oldBmp = Native.SelectObject(mem, dib);
                Native.BitBlt(mem, 0, 0, w, h, screen, x, y, 0x00CC0020 | 0x40000000);
                Marshal.Copy(bits, bgra, 0, bgra.Length);
            }
            finally
            {
                if (oldBmp != IntPtr.Zero && oldBmp != new IntPtr(-1)) Native.SelectObject(mem, oldBmp);
                if (dib != IntPtr.Zero) Native.DeleteObject(dib);
                if (mem != IntPtr.Zero) Native.DeleteDC(mem);
                if (screen != IntPtr.Zero) Native.ReleaseDC(IntPtr.Zero, screen);
            }
            return RecognizePixels(bgra, x, y, w, h, GetI(a, "scale", 0));
        }

        static Dictionary<string, object> WindowOcr(Dictionary<string, object> args, IntPtr window)
        {
            RECT bounds;
            string geometry = ScreenshotGeometry(window, out bounds);
            if (geometry == null) throw new Exception("OCR_TARGET_UNAVAILABLE: window closed or minimized");
            using (var frames = new WindowFrames(window, bounds)) {
                RECT r = frames.Bounds;
                int x = GetI(args, "x", r.Left), y = GetI(args, "y", r.Top);
                int w = GetI(args, "width", r.Right - r.Left), h = GetI(args, "height", r.Bottom - r.Top);
                int[] requested = { x, y, w, h };
                int left = Math.Max(x, r.Left), top = Math.Max(y, r.Top);
                long right = Math.Min((long)x + w, r.Right), bottom = Math.Min((long)y + h, r.Bottom);
                if (w <= 0 || h <= 0 || right <= left || bottom <= top)
                    throw new Exception("OCR region outside window surface " + String.Join(",", new int[] { r.Left, r.Top, r.Right-r.Left, r.Bottom-r.Top }));
                x = left; y = top; w = (int)(right-left); h = (int)(bottom-top);
                if ((long)w*h > 16L*1024*1024) throw new Exception("OCR region exceeds 16M pixels; crop tighter");
                frames.Sample();
                byte[] pixels = frames.Pixels;
                if (x != r.Left || y != r.Top || w != r.Right-r.Left || h != r.Bottom-r.Top) {
                    pixels = new byte[checked(w*h*4)];
                    for (int i = 0; i < h; i++) Buffer.BlockCopy(frames.Pixels,
                        ((y-r.Top+i)*(r.Right-r.Left)+x-r.Left)*4, pixels, i*w*4, w*4);
                }
                var result = RecognizePixels(pixels, x, y, w, h, GetI(args, "scale", 0));
                ValidateCaptureTarget(args, window);
                if (ScreenshotGeometry(window, out bounds) != geometry) throw new Exception("OCR_TARGET_CHANGED: observe this window again");
                if (requested[0] != x || requested[1] != y || requested[2] != w || requested[3] != h)
                    result["requestedRegion"] = requested;
                result["hwnd"] = window.ToInt64(); result["captureBackend"] = "windows-graphics-capture";
                return result;
            }
        }

        static byte[] EnlargeOcrPixels(byte[] pixels, int width, int height)
        {
            // Preserve GDI screen captures whose unused alpha byte may be zero.
            var pin = GCHandle.Alloc(pixels, GCHandleType.Pinned);
            try {
                using (var source = new Bitmap(width, height, width*4, PixelFormat.Format32bppRgb, pin.AddrOfPinnedObject()))
                using (var target = new Bitmap(width*2, height*2, PixelFormat.Format32bppArgb)) {
                    using (var g = Graphics.FromImage(target)) {
                        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                        g.PixelOffsetMode = PixelOffsetMode.Half;
                        g.DrawImage(source, new Rectangle(0, 0, target.Width, target.Height));
                    }
                    var bits = target.LockBits(new Rectangle(0, 0, target.Width, target.Height), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
                    try {
                        byte[] data = new byte[target.Width*target.Height*4];
                        Marshal.Copy(bits.Scan0, data, 0, data.Length);
                        return data;
                    } finally { target.UnlockBits(bits); }
                }
            } finally { pin.Free(); }
        }

        static Dictionary<string, object> RecognizePixels(byte[] bgra, int x, int y, int w, int h, int requestedScale)
        {
            bool fits = (long)w*h <= 1024*1024 && Math.Max(w,h)*2L <= OcrEngine.MaxImageDimension;
            if (requestedScale < 0 || requestedScale > 2 || (requestedScale == 2 && !fits))
                throw new Exception("OCR scale 2 requires a crop within 1M pixels and the Windows OCR dimension limit");
            int scale = requestedScale == 0 ? (fits ? 2 : 1) : requestedScale;
            if (scale == 2) bgra = EnlargeOcrPixels(bgra, w, h);
            OcrResult result;
            using (SoftwareBitmap bitmap = SoftwareBitmap.CreateCopyFromBuffer(
                WindowsRuntimeBufferExtensions.AsBuffer(bgra), BitmapPixelFormat.Bgra8, w*scale, h*scale))
                result = _ocrEngine.RecognizeAsync(bitmap).AsTask().GetAwaiter().GetResult();
            List<object> lines = new List<object>();
            StringBuilder joined = new StringBuilder();
            foreach (OcrLine line in result.Lines)
            {
                List<object> words = new List<object>();
                foreach (OcrWord word in line.Words)
                {
                    var box = word.BoundingRect;
                    int left = (int)(box.X/scale), top = (int)(box.Y/scale);
                    words.Add(Dict("text", word.Text, "x", x+left, "y", y+top,
                        "w", (int)Math.Ceiling((box.X+box.Width)/scale)-left,
                        "h", (int)Math.Ceiling((box.Y+box.Height)/scale)-top));
                }
                lines.Add(Dict("text", line.Text, "words", words));
                if (joined.Length > 0) joined.Append('\n');
                joined.Append(line.Text);
            }
            return Dict("lines", lines, "text", joined.ToString(), "language", _ocrLanguage, "scale", scale,
                "region", new int[] { x, y, w, h });
        }

        [DllImport("user32.dll")]
        static extern IntPtr GetAncestor(IntPtr window, uint flags);

        static string ScreenshotGeometry(IntPtr window, out RECT bounds)
        {
            bounds = new RECT();
            if (!Native.IsWindowVisible(window) || Native.IsIconic(window) || !Native.GetWindowRect(window, out bounds) ||
                bounds.Right <= bounds.Left || bounds.Bottom <= bounds.Top) return null;
            uint dpi = 0;
            try { dpi = Native.GetDpiForWindow(window); } catch (EntryPointNotFoundException) { }
            return String.Join(",", new object[] { window.ToInt64(), PidOf(window), bounds.Left, bounds.Top,
                bounds.Right, bounds.Bottom, dpi, Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN),
                Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN), Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN),
                Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN) });
        }

        sealed class ClickControl
        {
            public System.Windows.Rect Rect;
            public string RuntimeId, Name, Id;
            public int Role;
            public static ClickControl Read(AutomationElement e)
            {
                var c = e.Cached;
                var type = c.ControlType;
                if (type != ControlType.Button && type != ControlType.Hyperlink && type != ControlType.CheckBox &&
                    type != ControlType.RadioButton && type != ControlType.MenuItem && type != ControlType.TabItem &&
                    type != ControlType.ListItem && type != ControlType.ComboBox) return null;
                var ids = e.GetRuntimeId(); var rect = c.BoundingRectangle;
                if (!c.IsEnabled || c.IsOffscreen || ids == null || ids.Length == 0 || rect.IsEmpty || rect.Width <= 0 || rect.Height <= 0) return null;
                return new ClickControl { Rect = rect, Role = type.Id, Name = c.Name, Id = c.AutomationId,
                    RuntimeId = String.Join(".", ids) };
            }
            public bool Same(ClickControl other)
            {
                return other != null && RuntimeId == other.RuntimeId && Id == other.Id && Role == other.Role &&
                    Name == other.Name && Rect == other.Rect;
            }
        }
        // A slow UIA provider must not hold the screenshot worker. At most one provider scan
        // is outstanding. Pixel evidence remains available if there is no usable control.
        static int witnessProviderBusy;
        static Task<T> StartWitnessRead<T>(Func<T> query) where T : class
        {
            if (Interlocked.CompareExchange(ref witnessProviderBusy, 1, 0) != 0) return null;
            return Task.Run(delegate {
                try { return query(); } catch { return null; }
                finally { Interlocked.Exchange(ref witnessProviderBusy, 0); }
            });
        }
        static CacheRequest WitnessCache()
        {
            var cache = UiSelectorCache(); cache.Add(AutomationElement.BoundingRectangleProperty);
            cache.Add(AutomationElement.IsEnabledProperty); cache.Add(AutomationElement.IsOffscreenProperty); return cache;
        }
        static List<ClickControl> ReadClickControls(IntPtr window)
        {
            var result = new List<ClickControl>(); var cache = WitnessCache();
            var root = AutomationElement.FromHandle(window);
            UiWalkBounded(root, 5, 72, 73, new UiReadBudget(120, UiClockMs),
                delegate(AutomationElement e) {
                    if (e != root) try { var c = ClickControl.Read(e); if (c != null) result.Add(c); } catch (ElementNotAvailableException) { }
                    return false;
                }, delegate(AutomationElement e) { return TreeWalker.ControlViewWalker.GetFirstChild(e, cache); },
                delegate(AutomationElement e) { return TreeWalker.ControlViewWalker.GetNextSibling(e, cache); });
            return result;
        }
        static ClickControl ControlAt(int x, int y)
        {
            var cache = WitnessCache();
            using (cache.Activate()) {
                var e = AutomationElement.FromPoint(new System.Windows.Point(x, y));
                for (int depth = 0; e != null && depth < 5; depth++) {
                    var c = ClickControl.Read(e); if (c != null) return c;
                    e = TreeWalker.ControlViewWalker.GetParent(e, cache);
                }
            }
            return null;
        }

        sealed class ClickWitness
        {
            public string Id, Geometry;
            public RECT Bounds;
            public byte[] Pixels, InitialPixels; // cursor-free RGB, one sample every four physical pixels
            public int Bytes { get { return Pixels.Length + (InitialPixels == null ? 0 : InitialPixels.Length); } }
            public List<ClickControl> Controls;
        }
        static readonly Queue<ClickWitness> clickWitnesses = new Queue<ClickWitness>();
        static int witnessBytes;
        static string RememberClickWitness(string geometry, RECT bounds, byte[] pixels, List<ClickControl> controls, byte[] initial)
        {
            const int limit = 16 * 1024 * 1024;
            var id = Guid.NewGuid().ToString("N");
            var shot = new ClickWitness { Id = id, Geometry = geometry, Bounds = bounds, Pixels = pixels, Controls = controls };
            if (controls != null && controls.Count != 0 && !Object.ReferenceEquals(initial,pixels) && !initial.SequenceEqual(pixels))
                shot.InitialPixels = initial;
            while (clickWitnesses.Count > 0 && (clickWitnesses.Count >= 12 || witnessBytes + shot.Bytes > limit))
                witnessBytes -= clickWitnesses.Dequeue().Bytes;
            if (shot.Bytes <= limit) {
                clickWitnesses.Enqueue(shot); witnessBytes += shot.Bytes; return id;
            }
            return null;
        }
        static bool SameClickPatch(ClickWitness shot, byte[] current, int x, int y)
        {
            if (current == null || current.Length != shot.Pixels.Length) return false;
            int width = shot.Bounds.Right - shot.Bounds.Left, height = shot.Bounds.Bottom - shot.Bounds.Top;
            int columns = (width + 3) / 4, changed = 0;
            x -= shot.Bounds.Left; y -= shot.Bounds.Top;
            if (x < 0 || y < 0 || x >= width || y >= height) return false;
            for (int row = Math.Max(0, y - 18) / 4; row <= Math.Min(height - 1, y + 18) / 4; row++)
                for (int col = Math.Max(0, x - 32) / 4; col <= Math.Min(width - 1, x + 32) / 4; col++) {
                    int i = 3 * (row * columns + col);
                    if (Math.Abs(shot.Pixels[i] - current[i]) > 12 || Math.Abs(shot.Pixels[i+1] - current[i+1]) > 12 ||
                        Math.Abs(shot.Pixels[i+2] - current[i+2]) > 12) if (++changed >= 3) return false;
                }
            return true;
        }
        static string CheckClickWitness(Dictionary<string, object> args, int x, int y)
        {
            string id = GetS(args, "shotWitness", null);
            if (id == null) return null;
            IntPtr hwnd = new IntPtr(GetI(args, "expectHwnd", 0)); RECT bounds;
            var shot = clickWitnesses.FirstOrDefault(w => w.Id == id);
            if (shot != null && ScreenshotGeometry(hwnd, out bounds) == shot.Geometry) {
                var oldControl = shot.Controls == null ? null : shot.Controls.Where(c => c.Rect.Contains(x, y))
                    .OrderBy(c => c.Rect.Width * c.Rect.Height).FirstOrDefault();
                var query = StartWitnessRead(delegate { return new ClickControl[] { ControlAt(x, y) }; });
                bool ready = query != null && query.Wait(250) && query.Result != null;
                var current = ready ? query.Result[0] : null;
                if (oldControl != null) {
                    if (ready && oldControl.Same(current) &&
                        (shot.InitialPixels == null || SameClickPatch(shot, shot.InitialPixels, x, y))) return "uia";
                } else if (ready && current == null) {
                    try {
                        using (var frames = new WindowFrames(hwnd, bounds))
                            if (frames.Bounds.Left == shot.Bounds.Left && frames.Bounds.Top == shot.Bounds.Top &&
                                frames.Bounds.Right == shot.Bounds.Right && frames.Bounds.Bottom == shot.Bounds.Bottom &&
                                SameClickPatch(shot, frames.Sample(), x, y)) return "pixels";
                    } catch { /* unavailable pixels cannot authorize the old click */ }
                }
            }
            throw InputInterrupted("STALE_SCREENSHOT", "Click target changed or its observation expired. Inspect this window again.");
        }

        static void CheckScreenshotPoint(Dictionary<string, object> a, int x, int y)
        {
            string expected = GetS(a, "shotGeometry", null);
            if (expected == null && !GetB(a, "strictHwnd", false)) return;
            IntPtr window = new IntPtr(GetI(a, "expectHwnd", 0));
            RECT bounds;
            POINT point; point.X = x; point.Y = y;
            if ((expected != null && ScreenshotGeometry(window, out bounds) != expected) || !Native.IsWindowEnabled(window) ||
                GetAncestor(Native.WindowFromPoint(point), 2) != window ||
                GetAncestor(Native.GetForegroundWindow(), 2) != window)
                throw InputInterrupted(expected != null ? "STALE_SCREENSHOT" : "INPUT_TARGET_CHANGED",
                    "The window moved, changed focus, or the point is covered. Observe the named window again.");
        }

        // Only a matching settled observation, with the same input tick and geometry, earns
        // the short repeat window. A change during either path starts a full quiet interval.
        static string lastCaptureKey;
        static byte[] lastCaptureSample;
        static uint lastCaptureInput;
        static readonly Stopwatch CaptureClock = Stopwatch.StartNew();
        static long lastSettledAt;
        static bool WaitForCapture(Dictionary<string, object> args, string key, Func<byte[]> sample,
            out int elapsed, out double difference)
        {
            string mode = GetS(args, "wait", "auto");
            int cap = Math.Max(1, GetI(args, "waitCapMs", mode == "auto" ? 2500 : 10000));
            int quiet = Math.Max(1, GetI(args, "stableMs", mode == "auto" ? 450 : 700));
            var timer = Stopwatch.StartNew();
            uint input = Native.LastInputTick();
            byte[] previous = sample();
            bool repeat = mode == "auto" && !args.ContainsKey("stableMs") && key == lastCaptureKey &&
                CaptureClock.ElapsedMilliseconds - lastSettledAt < 12000 && input == lastCaptureInput &&
                previous != null && lastCaptureSample != null && previous.SequenceEqual(lastCaptureSample);
            lastCaptureKey = null; lastCaptureSample = null;
            long quietSince = timer.ElapsedMilliseconds;
            int required = repeat ? Math.Min(205, quiet) : quiet;
            difference = 0;
            do {
                long remaining = cap - timer.ElapsedMilliseconds;
                if (remaining <= 0) break;
                Thread.Sleep((int)Math.Min(45, Math.Min(remaining, Math.Max(1, required - (timer.ElapsedMilliseconds - quietSince)))));
                byte[] current = sample();
                uint tick = Native.LastInputTick();
                difference = Object.ReferenceEquals(current, previous) && current != null ? 0 : SigDiffPct(previous, current, 4);
                if (difference > 0 || input != tick) { quietSince = timer.ElapsedMilliseconds; required = quiet; input = tick; }
                previous = current;
                if (current != null && timer.ElapsedMilliseconds - quietSince >= required) {
                    lastCaptureKey = key; lastCaptureSample = current; lastCaptureInput = tick;
                    lastSettledAt = CaptureClock.ElapsedMilliseconds; elapsed = (int)timer.ElapsedMilliseconds; return true;
                }
            } while (timer.ElapsedMilliseconds < cap);
            elapsed = (int)timer.ElapsedMilliseconds; return false;
        }

        static void ValidateCaptureTarget(Dictionary<string, object> args, IntPtr hwnd)
        {
            // WGC reads exactly this surface even if the confirmed app is behind another window.
            if (hwnd != IntPtr.Zero && _kickoffFocus.Confirms(hwnd.ToInt64(), PidOf(hwnd)) && Native.IsWindow(hwnd) &&
                (!IsHostWindow(hwnd) || HostDrivingAllowed())) return;
            IntPtr owner = new IntPtr(_kickoffFocus.Target);
            if (hwnd != IntPtr.Zero && owner != IntPtr.Zero && hwnd != owner && _kickoffFocus.Confirms(owner.ToInt64(), PidOf(owner)) &&
                (!IsHostWindow(owner) || HostDrivingAllowed()) && FeedbackSurface(owner) == hwnd) return;
            ValidateKickoffCapture(args);
            if (hwnd != IntPtr.Zero && GetB(args, "__kickoff", true) && Panic.CycleLit && !Panic.Stopped &&
                !Panic.Exited && hwnd != TopLevel(Native.GetForegroundWindow()))
                throw new Exception("KICKOFF-FOCUS-REQUIRED: select this window before observing its background surface");
        }

        static Dictionary<string, object> Capture(Dictionary<string, object> a)
        {
            IntPtr shotWindow = new IntPtr(GetI(a, "shotWindow", 0));
            ValidateCaptureTarget(a, shotWindow);
            int vx = Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN);
            int vy = Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN);
            int vw = Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN);
            int vh = Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN);
            int x = GetI(a, "x", vx), y = GetI(a, "y", vy);
            int w = GetI(a, "width", vw), h = GetI(a, "height", vh);
            string geometry = null;
            if (shotWindow != IntPtr.Zero)
            {
                RECT bounds;
                geometry = ScreenshotGeometry(shotWindow, out bounds);
                if (geometry == null) throw new Exception("SCREENSHOT_WINDOW_UNAVAILABLE: select a visible window");
                x = bounds.Left; y = bounds.Top;
                w = bounds.Right - x; h = bounds.Bottom - y;
            }
            if (shotWindow == IntPtr.Zero && GetB(a, "clamp", true))
            {
                int x2 = Math.Max(x, vx), y2 = Math.Max(y, vy);
                int x3 = (int)Math.Min((long)x + w, (long)vx + vw), y3 = (int)Math.Min((long)y + h, (long)vy + vh);
                if (x3 <= x2 || y3 <= y2) throw new Exception("region outside virtual desktop");
                x = x2; y = y2; w = x3 - x2; h = y3 - y2;
            }
            bool withCursor = GetB(a, "cursor", false);

            string waitMode = GetS(a, "wait", "auto");
            bool settled = true, cursorDrawn = false;
            int settleMs = 0, cursorFlags = 0, cursorAtX = 0, cursorAtY = 0;
            double settleDiff = 0;
            long capturedAt;
            bool foregroundAtCapture = shotWindow != IntPtr.Zero && GetAncestor(Native.GetForegroundWindow(), 2) == shotWindow;
            string witness = null;
            Bitmap managed;
            if (shotWindow != IntPtr.Zero) {
                RECT bounds;
                if (ScreenshotGeometry(shotWindow, out bounds) != geometry) throw new Exception("STALE_SCREENSHOT: window changed before capture");
                try {
                    bool keepWitness = foregroundAtCapture && GetB(a, "clickWitness", false);
                    using (var frames = new WindowFrames(shotWindow, bounds)) {
                        byte[] firstPixels = keepWitness ? frames.Sample() : null;
                        var controls = keepWitness ? StartWitnessRead(delegate { return ReadClickControls(shotWindow); }) : null;
                        if (waitMode == "none") { if (!keepWitness) frames.Sample(); }
                        else settled = WaitForCapture(a, geometry, frames.Sample, out settleMs, out settleDiff);
                        x = frames.Bounds.Left; y = frames.Bounds.Top;
                        w = frames.Bounds.Right - x; h = frames.Bounds.Bottom - y;
                        managed = frames.ToBitmap(); capturedAt = frames.CapturedAt;
                        if (keepWitness && settled) {
                            byte[] captured = frames.Signature;
                            var matched = controls != null && controls.Wait(120) ? controls.Result : null;
                            witness = RememberClickWitness(geometry, frames.Bounds, captured, matched, firstPixels);
                        }
                    }
                } catch (Exception ex) {
                    throw new Exception("CAPTURE_UNAVAILABLE: Windows.Graphics.Capture could not read this window: " + ex.GetBaseException().Message);
                }
                if (withCursor) {
                    CURSORINFO ci = new CURSORINFO(); ci.cbSize = (uint)Marshal.SizeOf(typeof(CURSORINFO));
                    if (Native.GetCursorInfo(ref ci)) {
                        cursorFlags = (int)ci.flags; cursorAtX = ci.ptScreenPos.X; cursorAtY = ci.ptScreenPos.Y;
                        if ((ci.flags & Native.CURSOR_SHOWING) != 0 && GetAncestor(Native.WindowFromPoint(ci.ptScreenPos), 2) == shotWindow) {
                            using (Graphics graphics = Graphics.FromImage(managed)) {
                                IntPtr dc = graphics.GetHdc();
                                try { cursorDrawn = Native.DrawIconEx(dc, cursorAtX - x, cursorAtY - y, ci.hCursor, 0, 0, 0, IntPtr.Zero, Native.DI_NORMAL); }
                                finally { graphics.ReleaseHdc(dc); }
                            }
                        }
                    }
                }
            } else {
                if (waitMode != "none")
                    settled = WaitForCapture(a, String.Join(",", new int[] { x, y, w, h }),
                        delegate { return CaptureRegionSamples(x, y, w, h, 8); }, out settleMs, out settleDiff);
                ValidateKickoffCapture(a);
                IntPtr screen = Native.GetDC(IntPtr.Zero);
                IntPtr mem = Native.CreateCompatibleDC(screen);
                Native.BITMAPINFO bmi = new Native.BITMAPINFO();
                bmi.bmiHeader.biSize = (uint)Marshal.SizeOf(typeof(Native.BITMAPINFOHEADER));
                bmi.bmiHeader.biWidth = w; bmi.bmiHeader.biHeight = -h;
                bmi.bmiHeader.biPlanes = 1; bmi.bmiHeader.biBitCount = 32;
                bmi.bmiHeader.biCompression = 0;
                IntPtr bits;
                IntPtr dib = Native.CreateDIBSection(screen, ref bmi, 0, out bits, IntPtr.Zero, 0);
                IntPtr old = Native.SelectObject(mem, dib);
                // SRCCOPY | CAPTUREBLT so layered windows are included
                Native.BitBlt(mem, 0, 0, w, h, screen, x, y, 0x00CC0020 | 0x40000000);
                capturedAt = NowMs();
                if (withCursor)
                {
                    CURSORINFO ci = new CURSORINFO();
                    ci.cbSize = (uint)Marshal.SizeOf(typeof(CURSORINFO));
                    if (Native.GetCursorInfo(ref ci))
                    {
                        cursorFlags = (int)ci.flags; cursorAtX = ci.ptScreenPos.X; cursorAtY = ci.ptScreenPos.Y;
                        if ((ci.flags & Native.CURSOR_SHOWING) != 0)
                        {
                            // Draw straight into the DC that already owns the DIB. The first
                            // version created a second DC and SelectObject'd the SAME bitmap into
                            // it — GDI forbids a bitmap living in two DCs at once, that SelectObject
                            // failed silently, and DrawIconEx painted into memG's default 1x1
                            // monochrome bitmap. Result: cursorDrawn=true with no arrow in the image.
                            cursorDrawn = Native.DrawIconEx(mem, ci.ptScreenPos.X - x, ci.ptScreenPos.Y - y, ci.hCursor, 0, 0, 0, IntPtr.Zero, Native.DI_NORMAL);
                        }
                    }
                }
                // copy DIB pixels into a managed bitmap BEFORE freeing the DIB —
                // a Bitmap that wraps DIB memory must never outlive the DIB
                Bitmap wrap = new Bitmap(w, h, 4 * w, PixelFormat.Format32bppRgb, bits);
                managed = new Bitmap(w, h);
                using (Graphics cg = Graphics.FromImage(managed))
                {
                    cg.DrawImage(wrap, 0, 0, w, h);
                }
                wrap.Dispose();
                Native.SelectObject(mem, old);
                Native.DeleteObject(dib); Native.DeleteDC(mem); Native.ReleaseDC(IntPtr.Zero, screen);
            }
            try {
                ValidateCaptureTarget(a, shotWindow);
                RECT after;
                if (geometry != null && ScreenshotGeometry(shotWindow, out after) != geometry)
                    throw new Exception("STALE_SCREENSHOT: window geometry changed during capture; capture again");
            }
            catch { managed.Dispose(); throw; } // discard pixels if focus changed during capture
            Bitmap bmp = managed;

            int maxWidth = GetI(a, "maxWidth", 0);
            Bitmap outBmp = bmp;
            if (maxWidth > 0 && bmp.Width > maxWidth)
            {
                int nw = maxWidth;
                int nh = (int)Math.Round((double)bmp.Height * maxWidth / bmp.Width);
                outBmp = new Bitmap(nw, nh);
                using (Graphics g = Graphics.FromImage(outBmp))
                {
                    g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                    g.DrawImage(bmp, 0, 0, nw, nh);
                }
                bmp.Dispose();
            }
            string fmt = GetS(a, "format", "jpeg");
            long q = GetI(a, "quality", 75);
            string mime = "image/jpeg";
            MemoryStream ms = new MemoryStream();
            if (fmt == "png") { mime = "image/png"; outBmp.Save(ms, ImageFormat.Png); }
            else
            {
                ImageCodecInfo codec = null;
                foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders()) if (c.MimeType == "image/jpeg") codec = c;
                EncoderParameters ep = new EncoderParameters(1);
                ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, q);
                outBmp.Save(ms, codec, ep);
            }
            int imageWidth = outBmp.Width, imageHeight = outBmp.Height;
            outBmp.Dispose();
            POINT cp2; Native.GetCursorPos(out cp2);
            Dictionary<string, object> res = Dict(
                "image", Convert.ToBase64String(ms.ToArray()),
                "mime", mime,
                "region", Dict("x", x, "y", y, "width", w, "height", h),
                "scaledTo", imageWidth,
                "imageSize", new int[] { imageWidth, imageHeight },
                "capturedAt", capturedAt,
                "cursor", PtDict(cp2.X, cp2.Y),
                "ts", NowMs());
            res["captureBackend"] = shotWindow == IntPtr.Zero ? "desktop-bitblt" : "windows-graphics-capture";
            if (geometry != null) {
                res["hwnd"] = shotWindow.ToInt64();
                if (witness != null) res["shotWitness"] = witness;
                if ((!GetB(a, "clickWitness", false) || witness != null) && foregroundAtCapture && GetAncestor(Native.GetForegroundWindow(), 2) == shotWindow) res["shotGeometry"] = geometry;
            }
            if (withCursor)
            {
                // Diagnostics for the visual-calibration contract: the pointer must be
                // burned into the image at cursorInImage, or a vision model cannot prove
                // that "the pixel I see" == "the pixel I click".
                res["cursorRequested"] = true;
                res["cursorDrawn"] = cursorDrawn;
                res["cursorFlags"] = cursorFlags;
                res["cursorScreenPos"] = PtDict(cursorAtX, cursorAtY);
                res["cursorInImage"] = Dict("x", (cursorAtX - x) * (double)imageWidth / w,
                    "y", (cursorAtY - y) * (double)imageHeight / h);
                res["cursorNote"] = cursorDrawn
                    ? "pointer burned into the image at cursorInImage"
                    : ((cursorFlags & 1) == 0
                        ? "pointer was HIDDEN (CURSOR_SHOWING=0) at capture time"
                        : "pointer outside the captured target or unavailable for drawing");
            }
            if (waitMode != "none")
            {
                res["settled"] = settled;
                res["settleMs"] = settleMs;
                res["settleDiffPct"] = Math.Round(settleDiff, 3);
                if (!settled)
                    res["settleNote"] = "The observed surface did not remain quiet before the deadline. Inspect again.";
            }
            // Tell the human a capture just happened: a yellow border flashes around the
            // captured rectangle. Deliberately fired AFTER the pixels are grabbed, so the
            // flash can never end up inside the screenshot it announces.
            if (GetB(a, "flash", true)) Glow.Flash(x, y, w, h, GetI(a, "flashMs", 620));
            return res;
        }

        static Dictionary<string, object> Annotate(Dictionary<string, object> a)
        {
            string img = GetS(a, "image", null);
            if (img == null) throw new Exception("image (base64) required");
            // JavaScriptSerializer yields System.Collections.ArrayList for JSON arrays
            // (NOT object[]), so the check must be the non-generic IEnumerable
            System.Collections.IEnumerable marksRaw = null;
            object m;
            if (a.TryGetValue("marks", out m) && m is System.Collections.IEnumerable) marksRaw = (System.Collections.IEnumerable)m;
            if (marksRaw == null) throw new Exception("marks required");
            MemoryStream inMs = new MemoryStream(Convert.FromBase64String(img));
            using (Bitmap bmp = new Bitmap(inMs))
            {
                using (Graphics g = Graphics.FromImage(bmp))
                {
                    g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
                    int i = 0;
                    float fontSz = Math.Max(11f, bmp.Width / 70f);
                    Font font = new Font("Consolas", fontSz, FontStyle.Bold);
                    float penW = Math.Max(2f, bmp.Width / 600f);
                    foreach (object mo in marksRaw)
                    {
                        Dictionary<string, object> mk = mo as Dictionary<string, object>;
                        if (mk == null) continue;
                        int mx = GetI(mk, "x", 0), my = GetI(mk, "y", 0);
                        int mw = GetI(mk, "w", 0), mh = GetI(mk, "h", 0);
                        string label = GetS(mk, "id", (i + 1).ToString());
                        using (Pen pen = new Pen(Color.FromArgb(255, 255, 70, 0), penW))
                        {
                            g.DrawRectangle(pen, mx, my, mw, mh);
                            SizeF sz = g.MeasureString(label, font);
                            g.FillRectangle(new SolidBrush(Color.FromArgb(255, 255, 70, 0)), mx, my - sz.Height, sz.Width + 4, sz.Height);
                            g.DrawString(label, font, Brushes.Black, mx + 2, my - sz.Height);
                        }
                        i++;
                    }
                }
                MemoryStream ms = new MemoryStream();
                ImageCodecInfo codec = null;
                foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders()) if (c.MimeType == "image/jpeg") codec = c;
                EncoderParameters ep = new EncoderParameters(1);
                ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)GetI(a, "quality", 80));
                bmp.Save(ms, codec, ep);
                return Dict("image", Convert.ToBase64String(ms.ToArray()), "mime", "image/jpeg");
            }
        }

        // ---------- input ----------
        static void ToAbs(int x, int y, out int ax, out int ay)
        {
            int vx = Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN);
            int vy = Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN);
            int vw = Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN);
            int vh = Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN);
            ax = (x - vx) * 65535 / Math.Max(1, vw - 1);
            ay = (y - vy) * 65535 / Math.Max(1, vh - 1);
        }

        // cbSize SendInput demands: sizeof(INPUT) as the OS defines it (40 x64 / 28 x86).
        static readonly int InputCbSize = Marshal.SizeOf(typeof(INPUT));

        /// Never let an injection fail silently again: SendInput returns the number of
        /// events actually inserted (0 = refused), and GetLastError explains why.
        static void SendInputChecked(INPUT[] arr)
        {
            if (arr == null || arr.Length == 0) return;
            // THE SHARED INJECTION BOUNDARY IS WHERE AN INTERRUPT MUST LAND (mid-action stop bug,
            // 2026-09-13). `Panic.Check` runs only at the TOP of an op, which is far too early: a
            // 2.5 s animated move, a drag or a long type keeps injecting for seconds after the brake —
            // measured on the production build: after Exit the pointer still travelled 480 px and the
            // op returned ok:true; after Engage, 724 px. Every real input event passes through here, so
            // the interrupt is enforced per event, and throwing ends the op through the normal error
            // path: no later stage runs and nothing reports success.
            //
            // CLEANUP IS EXEMPT BY CONSTRUCTION: ReleaseStuck() (the button/modifier UPS that prevent a
            // stuck drag) sends through Native.SendInput directly and never through this gate, so
            // stopping an action can never block the release that cleans it up.
            //
            // No lock is taken here — the flags are volatile reads — so this cannot deadlock against
            // Engage()/Exit() running on the hook or poll thread.
            if (Panic.Exited)
                throw new Exception("INTERRUPTED: computer use was ENDED (Ctrl+Alt+Q) while this action " +
                    "was in flight — no further input was injected and the action was not completed.");
            if (Panic.Engaged || Panic.Stopped)
                throw new Exception("INTERRUPTED: the machine was STOPPED while this action was in flight " +
                    "— no further input was injected (the human's brake wins over the action).");
            // THE ONE GATE EVERY REAL INJECTION PASSES: mark the injection in flight, re-anchor the
            // ACTING light on it, and clear the mark in a finally so the blue can never outlive the
            // input it is describing.
            CheckHumanInput();
            BeginActuation();
            Glow.InputBegin();
            try
            {
                Glow.KeepActing();
                uint sent = SendTrackedInput(arr);
                if (sent != (uint)arr.Length)
                {
                    int err = Marshal.GetLastWin32Error();
                    string msg = "unknown";
                    try { msg = new System.ComponentModel.Win32Exception(err).Message; } catch { }
                    throw new Exception("SendInput failed: injected " + sent + "/" + arr.Length +
                        " events, cbSize=" + InputCbSize + " (expected " + (IntPtr.Size == 8 ? 40 : 28) +
                        "), win32=" + err + " (" + msg + ")");
                }
            }
            finally { Glow.InputEnd(); }
        }

        static void SendMouse(uint flags, int dx, int dy, uint data)
        {
            INPUT inp = new INPUT();
            inp.type = Native.INPUT_MOUSE;
            inp.u.mi.dx = dx; inp.u.mi.dy = dy; inp.u.mi.mouseData = data; inp.u.mi.dwFlags = flags;
            // STAMP OUR OWN INPUT (2026-09-13). Without this, EVERY scroll this agent sends arrives at
            // the mouse hook unsigned, the human-takeover monitor reads it as the human's wheel and
            // brakes the session — and the STOP file then says "human scrolled the mouse wheel", so
            // the agent gets blamed for its own input (Observed three times tonight; the sibling
            // MouseInput() had always stamped this, SendMouse never did.)
            inp.u.mi.dwExtraInfo = Panic.OwnMagic;
            SendInputChecked(new INPUT[] { inp });
        }

        internal static string StandardCursorShape(IntPtr cursor, Func<int, IntPtr> load)
        {
            if (cursor == IntPtr.Zero) return "unknown";
            int[] ids = { 32644, 32645, 32643, 32642, 32646, 32512, 32513, 32649, 32514, 32515, 32648, 32650, 32651 };
            string[] names = { "resize-ew", "resize-ns", "resize-nesw", "resize-nwse", "move", "arrow", "ibeam", "hand", "wait", "cross", "not-allowed", "app-starting", "help" };
            for (int i = 0; i < ids.Length; i++) if (load(ids[i]) == cursor) return names[i];
            return "unknown"; // Custom/browser-drawn cursors do not reveal a CSS value.
        }

        static bool CursorMatches(string expected, string actual, bool visible)
        {
            if (String.IsNullOrEmpty(expected)) return true;
            if (!visible || actual == "unknown") return false;
            return expected == "resize" ? actual.StartsWith("resize-", StringComparison.Ordinal) : expected == actual;
        }

        static Dictionary<string, object> CursorEvidence(bool available, bool visible, IntPtr cursor, Func<int, IntPtr> load)
        {
            visible = available && visible;
            string shape = visible ? StandardCursorShape(cursor, load) : "unknown";
            string classification = !available ? "unavailable" : !visible ? "not-visible" : shape == "unknown" ? "unrecognized" : "standard";
            var result = Dict("available", available, "visible", visible, "shape", shape,
                "classification", classification, "source", "win32-standard-cursor");
            if (classification == "unrecognized")
                result["note"] = "Visible cursor handle does not match a supported Windows standard cursor. Browser col-resize/row-resize and custom cursors may be unrecognized; this does not prove a hit or a miss on a draggable handle.";
            return result;
        }

        static Dictionary<string, object> CursorSnapshot()
        {
            CURSORINFO ci = new CURSORINFO();
            ci.cbSize = (uint)Marshal.SizeOf(typeof(CURSORINFO));
            bool available = Native.GetCursorInfo(ref ci);
            bool visible = available && (ci.flags & Native.CURSOR_SHOWING) != 0;
            var result = CursorEvidence(available, visible, ci.hCursor,
                delegate(int id) { return Native.LoadCursor(IntPtr.Zero, new IntPtr(id)); });
            result["screenPos"] = available ? (object)PtDict(ci.ptScreenPos.X, ci.ptScreenPos.Y) : null;
            return result;
        }

        static Dictionary<string, object> Move(Dictionary<string, object> a)
        {
            int x = GetI(a, "x", int.MinValue), y = GetI(a, "y", int.MinValue);
            if (x == int.MinValue || y == int.MinValue) throw new Exception("x,y required");
            // the pointer ends up over (x,y), and that window is this op's victim
            HostGuardPoint(x, y, "move");
            AgentActing(a, "move");
            CheckHumanInput();
            int dur = GetI(a, "moveDurationMs", 250);
            AnimatedMove(x, y, dur);
            Thread.Sleep(GetI(a, "settleMs", 30));
            POINT p; Native.GetCursorPos(out p);
            if (Dist(p, x, y) > 40)
            {
                // drift after arrival: tolerate, re-assert absolutely
                _positionCorrections++; CheckHumanInput();
                AnimatedMove(x, y, dur);
                Thread.Sleep(30);
                Native.GetCursorPos(out p);
            }
            CheckHumanInput();
            return Dict("x", p.X, "y", p.Y, "positionCorrections", _positionCorrections, "cursor", CursorSnapshot(), "actionHwnd", TopLevel(Native.WindowFromPoint(p)).ToInt64());
        }

        static Rectangle ClickSampleRegion(int x, int y, Rectangle desktop)
        {
            int width = Math.Min(340, desktop.Width), height = Math.Min(340, desktop.Height);
            if (width <= 0 || height <= 0) return Rectangle.Empty;
            int left = (int)Math.Min(Math.Max((long)x - width / 2, desktop.Left), (long)desktop.Right - width);
            int top = (int)Math.Min(Math.Max((long)y - height / 2, desktop.Top), (long)desktop.Bottom - height);
            return new Rectangle(left, top, width, height);
        }

        static int VerificationNumber(Dictionary<string, object> rectangle, string key)
        {
            object raw;
            if (!rectangle.TryGetValue(key, out raw) || !(raw is int || raw is long || raw is double || raw is float || raw is decimal))
                throw new ArgumentException("missing integer " + key);
            double n = Convert.ToDouble(raw);
            if (Double.IsNaN(n) || Double.IsInfinity(n) || n != Math.Truncate(n) || n <= Int32.MinValue || n > Int32.MaxValue)
                throw new ArgumentException("invalid integer " + key);
            return (int)n;
        }
        static Rectangle VerificationSampleRegion(Dictionary<string, object> a, int x, int y, Rectangle desktop)
        {
            if (!a.ContainsKey("verificationRegion")) return ClickSampleRegion(x, y, desktop);
            try {
                var box = a["verificationRegion"] as Dictionary<string, object>;
                if (box == null) throw new ArgumentException("expected rectangle object");
                int rx = VerificationNumber(box, "x"), ry = VerificationNumber(box, "y");
                int rw = VerificationNumber(box, "width"), rh = VerificationNumber(box, "height");
                if (rw <= 0 || rh <= 0 || (long)rw * rh > 16777216 ||
                    (long)rx + rw > Int32.MaxValue || (long)ry + rh > Int32.MaxValue)
                    throw new ArgumentException("positive size, 16M pixel maximum, non-overflowing edges required");
                Rectangle requested = new Rectangle(rx, ry, rw, rh);
                Rectangle visible = Rectangle.Intersect(requested, desktop);
                if (visible.Width <= 0 || visible.Height <= 0) throw new ArgumentException("region is outside the virtual desktop");
                return visible;
            } catch (Exception error) {
                var refusal = new ArgumentException("INVALID_VERIFICATION_REGION: " + error.Message + "; no input was dispatched.");
                refusal.Data["code"] = "INVALID_VERIFICATION_REGION"; refusal.Data["outcome"] = "not-dispatched";
                throw refusal;
            }
        }
        static void AddPixelVerification(Dictionary<string, object> result, Dictionary<string, object> args,
            Rectangle region, byte[] before, byte[] after)
        {
            result["effectVerified"] = false;
            result["verificationAvailable"] = before != null && after != null && before.Length > 0 && before.Length == after.Length;
            result["verificationSource"] = args.ContainsKey("verificationRegion") ? "requested-region" : "click-neighborhood";
            result["verificationRegion"] = Dict("x", region.X, "y", region.Y, "width", region.Width, "height", region.Height);
            if (args.ContainsKey("verificationRegion")) result["requestedVerificationRegion"] = args["verificationRegion"];
            if (!(bool)result["verificationAvailable"]) {
                result["verificationNote"] = "Pixel samples unavailable; input completion does not establish the intended effect.";
                return;
            }
            double changed = Math.Round(SigDiffPct(before, after, 8), 2);
            result["changedPct"] = changed;
            result["verificationNote"] = "Sampled pixel difference only, not semantic verification. Inspect the expected result before replaying input.";
            if (changed < 0.15 && !args.ContainsKey("verify"))
                result["warning"] = "No sampled change in the " + (args.ContainsKey("verificationRegion") ? "requested witness region" : "click neighborhood") +
                    ". This is expected for an already-focused or already-satisfied control; an effect may also be delayed or elsewhere. " +
                    "Check the intended state and focus/receiver before retrying.";
        }

        static Dictionary<string, object> Click(Dictionary<string, object> a)
        {
            CheckScreenshotPoint(a, GetI(a, "x", 0), GetI(a, "y", 0));
            CheckClickWitness(a, GetI(a, "x", 0), GetI(a, "y", 0));
            Rectangle sampleRegion = VerificationSampleRegion(a, GetI(a, "x", 0), GetI(a, "y", 0), new Rectangle(
                Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN), Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN),
                Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN), Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN)));
            string btn = GetS(a, "button", "left");
            int clicks = Math.Max(1, Math.Min(3, GetI(a, "clicks", 1)));
            int gap = GetI(a, "intervalMs", 60);
            bool dryRun = GetB(a, "dryRun", false);
            if (!dryRun) AgentActing(a, "click");
            CheckHumanInput();
            // If the caller NAMED the window it wants to click in, put that window in front
            // first: a click on a covered pixel is delivered to whatever is on top of it (the
            // classic "the click went to the approval card instead" failure).
            //
            // A DRY RUN MUST NOT DO THIS. Refocusing the target would make the dry run answer
            // "the pixel belongs to the window you aimed at" by CONSTRUCTION — the measurement
            // would change the thing it measures. That bug hid a real occlusion for a whole test
            // round (2026-09-13): every dry run reported "ok" because it had just activated the
            // window it was asked about.
            // A caller-supplied window is re-asserted (raised, ALT tap, titlebar click) on the
            // next line, so it has to be checked BEFORE that: the pixel check further down comes
            // far too late to protect a window the worker was told to bring forward.
            if (!dryRun && (a.ContainsKey("expectHwnd") || a.ContainsKey("hwnd")))
            {
                HostGuardNamed(a, "click");
                FocusReport(a, true);
            }
            int dur = GetI(a, "moveDurationMs", 250);
            int tx = int.MinValue, ty = int.MinValue;
            string coveredBy = null;
            IntPtr under = IntPtr.Zero;
            // A click with NO point is delivered to wherever the pointer already is: that pixel is
            // the victim, and without this line the entire pixel precondition below is skipped and
            // the buttons fire at the current cursor with nothing checked at all.
            if (!dryRun && (!a.ContainsKey("x") || !a.ContainsKey("y"))) HostGuardCursor("click");
            if (a.ContainsKey("x") && a.ContainsKey("y"))
            {
                tx = GetI(a, "x", 0); ty = GetI(a, "y", 0);

                // ---- occlusion check, BEFORE the pointer travels ------------------------------
                // "The window is visible" does NOT mean the pixel belongs to it: anything can be
                // sitting on top. 2026-09-13 the human deliberately hid the target window behind
                // another one, and every click landed on the cover while every tool call reported
                // success — the failure was invisible because nothing ever asked who owns the
                // pixel. Ask first (one WindowFromPoint, ~microseconds), and refuse loudly when
                // the answer belongs to a DIFFERENT application. Same-process popups, context
                // menus and child dialogs are legitimate and stay allowed.
                POINT cp; cp.X = tx; cp.Y = ty;
                try { under = TopLevel(Native.WindowFromPoint(cp)); } catch { }
                IntPtr want = IntPtr.Zero;
                if (a.ContainsKey("expectHwnd")) want = new IntPtr(GetI(a, "expectHwnd", 0));
                else if (a.ContainsKey("hwnd")) want = new IntPtr(GetI(a, "hwnd", 0));
                if (want == IntPtr.Zero) want = _stickyHwnd;
                if (want != IntPtr.Zero && !Native.IsWindow(want)) want = IntPtr.Zero;

                // ONE precondition, general by construction: the pixel must belong to the process
                // we aimed at, and that process must be able to receive input at all. Everything
                // else a human would notice — covered, click-through, minimized, off-screen, hung,
                // elevated — falls out of these two facts, and each is reported by NAME.
                string blocked = null;
                string detail = null;
                // HOST GUARD, the first condition of the chain: this pixel belongs to the process
                // that spawned the worker (the DSH host - matched by pid or by image path, see
                // IsHostWindow). It comes first because it is the one refusal that is never
                // bypassable: allowCovered below deliberately does NOT authorise it. A dry run
                // reports it as the answer; the real click throws on the next lines, before the
                // pointer has travelled anywhere.
                bool hostVictim = IsHostWindow(under);
                if (hostVictim)
                {
                    blocked = "HOST-GUARDED";
                    detail = "click would be delivered to the DSH host window (pid " + PidOf(under) +
                             "); the agent must never drive its own host";
                }
                else if (under == IntPtr.Zero)
                {
                    // WindowFromPoint answers NULL for a pixel that belongs to NO window: outside
                    // every monitor, the -32000 parking lot of a minimized window, a non-current
                    // virtual desktop, a coordinate from a stale rect. Clicking there is meaningless
                    // at best and lands somewhere random at worst — a named failure, not a silent
                    // "ok" (found by testing the probe against the live desktop, 2026-09-13).
                    blocked = "UNREACHABLE";
                    detail = "no window owns that pixel — it is outside every monitor, or the rect you used is stale";
                }
                else if (want != IntPtr.Zero && under != want && PidOf(under) != PidOf(want))
                {
                    blocked = "COVERED";
                    detail = "the pixel belongs to \"" + Short(WinTitleOf(under), 50) + "\" (pid " + PidOf(under) +
                             "), not to the window you aimed at \"" + Short(WinTitleOf(want), 50) + "\" (pid " + PidOf(want) + ")";
                    coveredBy = under.ToInt64() + " \"" + Short(WinTitleOf(under), 50) + "\"";
                }
                else if (want != IntPtr.Zero && Native.IsIconic(want))
                { blocked = "MINIMIZED"; detail = "the target window is minimized"; }
                else if (want != IntPtr.Zero && IsOffScreen(want))
                { blocked = "OFFSCREEN"; detail = "the target window is parked off-screen (minimized or on another virtual desktop)"; }
                else if (under != IntPtr.Zero && ProcessElevated(PidOf(under)) && !SelfElevated())
                { blocked = "ELEVATED"; detail = "the receiving window (pid " + PidOf(under) + ") is elevated and this worker is not — UIPI will discard the click"; }
                // DRY RUN: report the verdict and stop. A dry run drives NOTHING (no pointer move,
                // no button), so it is allowed even while the brake is on — which is exactly when
                // you want to ask "would this click land where I think?" before re-arming. It must
                // never THROW: a failed precondition is the answer it was asked for.
                // A host click that passed GuardHostDriving (debug mode + full permission) must not
                // fall through to the generic `blocked != null` refusal below: the gate ALLOWS it,
                // while `blocked` still carries the preliminary "HOST-GUARDED" label. Clearing both
                // fields here is what makes the two gates actually usable (the 2026-11-09 report:
                // host-debug ON, danger-full-access, click still refused as HOST-GUARDED).
                bool hostClickAllowed = hostVictim && HostDrivingAllowed();
                if (dryRun)
                {
                    Dictionary<string, object> dry = Dict(
                        "dryRun", true, "wouldClickAt", Dict("x", tx, "y", ty),
                        "receives", under == IntPtr.Zero ? null : (object)(Short(WinTitleOf(under), 50) + " (pid " + PidOf(under) + ")"),
                        "receivesHwnd", under.ToInt64(),
                        "expected", want == IntPtr.Zero ? null : (object)(Short(WinTitleOf(want), 50) + " (pid " + PidOf(want) + ")"),
                        "wouldBlock", hostClickAllowed ? null : blocked,
                        "verdict", hostClickAllowed ? "ok — host-driving gates are open for this click"
                            : detail == null ? "ok — the pixel belongs to the intended window" : (blocked + ": " + detail));
                    return dry;
                }
                if (hostVictim)
                {
                    GuardHostDriving(unchecked((int)PidOf(under)), "click");
                    blocked = null;
                    detail = null;
                }
                bool allowCovered = GetB(a, "allowCovered", false);
                // NARROWED (2026-11-07): allowCovered is an escape for the target app's OWN embedded
                // renderer only. It used to authorise the click whatever owned the pixel, so an
                // unrelated front window could receive input meant for the target app — measured
                // live when a covered click landed on the agent's own GUI instead of WeChat. An
                // ancestor test cannot be spoofed by z-order: the receiver must be the target's
                // descendant process (WeChatAppEx under Weixin.exe, an Electron utility process).
                if (allowCovered && blocked == "COVERED" &&
                    !ProcessDescendsFrom(unchecked((int)PidOf(under)), unchecked((int)PidOf(want))))
                    throw new Exception("precondition failed (COVERED-UNRELATED): " + detail +
                        ". allowCovered only authorises the target application's own embedded renderer " +
                        "(a descendant of the target process); an unrelated window on top is never clicked. " +
                        "NOTHING was clicked. Bring the target into view, or aim at a pixel inside it.");
                if (blocked != null && !allowCovered)
                    throw new Exception("precondition failed (" + blocked + "): " + detail + ". NOTHING was clicked. " +
                        "Bring the target into view first (activate / move / restore), or pass allowCovered:true to click anyway. " +
                        "Use computer_uia at:\"" + tx + "," + ty + "\" for the full ground truth.");

                AnimatedMove(tx, ty, dur);
            }
            Thread.Sleep(GetI(a, "settleMs", 60));
            if (tx != int.MinValue)
            {
                POINT p; Native.GetCursorPos(out p);
                if (Dist(p, tx, ty) > 40)
                {
                    _positionCorrections++; CheckHumanInput();
                    AnimatedMove(tx, ty, dur);
                    Thread.Sleep(40);
                }
                // The window under the click point becomes the sticky target for later typing.
                try { SetSticky(under); } catch { }
            }
            // A cheap pixel witness, not a business-success condition. The caller may
            // identify an effect elsewhere (e.g. a player bar), independently of the click.
            bool verify = (tx != int.MinValue) && GetB(a, "verify", true);
            int bx = sampleRegion.X, by = sampleRegion.Y, bw = sampleRegion.Width, bh = sampleRegion.Height;
            byte[] before = verify ? FrameSignatureRect(bx, by, bw, bh, 8) : null;

            // Re-ask at the moment of injection: the pointer has travelled since the precondition
            // above, and the only promise that matters is about the pixel the button is really
            // pressed on. Cheap (one WindowFromPoint) and it closes the window between check and use.
            if (tx != int.MinValue) HostGuardPoint(tx, ty, "click");
            if (under == IntPtr.Zero) under = InputPointReceiver();

            string checkedTarget = null;
            uint down = Native.MOUSEEVENTF_LEFTDOWN, up = Native.MOUSEEVENTF_LEFTUP;
            if (btn == "right") { down = Native.MOUSEEVENTF_RIGHTDOWN; up = Native.MOUSEEVENTF_RIGHTUP; }
            else if (btn == "middle") { down = Native.MOUSEEVENTF_MIDDLEDOWN; up = Native.MOUSEEVENTF_MIDDLEUP; }
            CheckScreenshotPoint(a, tx, ty);
            using (GuardReceiver(under, InputWindowPid(under), false)) {
                var modifiers = new List<ushort>();
                if (GetB(a, "ctrl", false)) modifiers.Add(0x11);
                if (GetB(a, "shift", false)) modifiers.Add(0x10);
                KeyboardChord.Run(modifiers, SendKey, ReleaseKeyForCleanup,
                    delegate(ushort vk) { return (Native.GetAsyncKeyState(vk) & 0x8000) != 0; },
                    delegate {
                        for (int i = 0; i < clicks; i++) {
                            if (i == 0) checkedTarget = CheckClickWitness(a, tx, ty);
                            CheckHumanInput();
                            CheckScreenshotPoint(a, tx, ty);
                            SendMouse(down, 0, 0, 0);
                            WaitForKeyHold(GetI(a, "holdMs", 30));
                            SendMouse(up, 0, 0, 0);
                            if (i < clicks - 1) Thread.Sleep(gap);
                        }
                    });
            }
            EndActuationForReadback();
            byte[] after = null;
            if (verify && before != null)
            {
                Thread.Sleep(GetI(a, "verifyDelayMs", 240));
                after = FrameSignatureRect(bx, by, bw, bh, 8);
            }
            POINT fp; Native.GetCursorPos(out fp);
            Dictionary<string, object> clickFocus = FocusReport(a, false);
            CheckHumanInput();
            Dictionary<string, object> clickOut = Dict("x", fp.X, "y", fp.Y, "positionCorrections", _positionCorrections, "focus", clickFocus);
            if (_lastRefocus != null) clickOut["refocused"] = _lastRefocus;
            if (checkedTarget != null) clickOut["targetCheck"] = checkedTarget;
            if (under != IntPtr.Zero) clickOut["actionHwnd"] = TopLevel(under).ToInt64();
            if (coveredBy != null) clickOut["coveredBy"] = coveredBy;
            if (under != IntPtr.Zero)
                clickOut["receiver"] = Short(WinTitleOf(under), 40) + " (pid " + PidOf(under) + ")";
            if (verify) AddPixelVerification(clickOut, a, sampleRegion, before, after);
            return clickOut;
        }

        static Exception DragPrecondition(string code, string detail)
        {
            var error = InputInterrupted(code, detail + " No drag button was pressed; earlier focus or pointer movement may have occurred.");
            error.Data["dragStarted"] = false;
            return error;
        }

        static Dictionary<string, object> CheckDragCursor(string expected, Dictionary<string, object> actual)
        {
            expected = (expected ?? "").Trim().ToLowerInvariant();
            string shape = (string)actual["shape"];
            string classification = (string)actual["classification"];
            string status = expected.Length == 0 ? "not-requested" : CursorMatches(expected, shape, (bool)actual["visible"])
                ? "matched" : classification == "standard" ? "mismatched" : "unverifiable";
            var check = Dict("status", status, "expected", expected.Length == 0 ? null : (object)expected, "observed", shape);
            if (status == "mismatched" || status == "unverifiable") {
                string detail = status == "mismatched"
                    ? "Expected " + expected + ", observed standard cursor " + shape + ". Re-observe the intended handle before retrying."
                    : "Cannot verify expected cursor " + expected + ": classification=" + classification + ". An unknown/unavailable cursor is not proof of an incorrect target. Browser col-resize/row-resize may use nonstandard cursors. If fresh independent geometry and hit-testing confirm the handle, the optional expectCursor may be omitted; verify the application result afterward.";
                // Keep the existing error code for callers; cursorCheck distinguishes a known
                // shape disagreement from missing evidence. Neither is converted to a match.
                var error = DragPrecondition("CURSOR_MISMATCH", detail);
                error.Data["expectedCursor"] = expected;
                error.Data["actualCursor"] = actual;
                error.Data["cursorCheck"] = check;
                throw error;
            }
            return check;
        }

        static IntPtr CheckDragStart(Dictionary<string, object> a, int x, int y)
        {
            HostGuardPoint(x, y, "drag");
            POINT point; point.X = x; point.Y = y;
            IntPtr under = TopLevel(Native.WindowFromPoint(point));
            IntPtr want = a.ContainsKey("expectHwnd") ? new IntPtr(GetI(a, "expectHwnd", 0)) : _stickyHwnd;
            if (under == IntPtr.Zero) throw DragPrecondition("DRAG_START_UNREACHABLE", "No window owns the drag start pixel.");
            if (want != IntPtr.Zero) {
                if (!Native.IsWindow(want) || Native.IsIconic(want) || IsOffScreen(want))
                    throw DragPrecondition("DRAG_TARGET_UNAVAILABLE", "The expected drag window is gone, minimized or off-screen.");
                if (under != want && PidOf(under) != PidOf(want))
                    throw DragPrecondition("DRAG_START_COVERED", "The start pixel belongs to hwnd=" + under.ToInt64() + ", not expected hwnd=" + want.ToInt64() + ". Re-observe the target.");
            }
            if (ProcessElevated(PidOf(under)) && !SelfElevated())
                throw DragPrecondition("DRAG_START_ELEVATED", "The drag receiver is elevated and this worker cannot inject into it.");
            return under;
        }

        static Dictionary<string, object> Drag(Dictionary<string, object> a)
        {
            int fx = GetI(a, "fromX", int.MinValue), fy = GetI(a, "fromY", int.MinValue);
            int tx = GetI(a, "toX", int.MinValue), ty = GetI(a, "toY", int.MinValue);
            if (fx == int.MinValue || fy == int.MinValue || tx == int.MinValue || ty == int.MinValue)
                throw new Exception("fromX,fromY,toX,toY required");
            CheckScreenshotPoint(a, fx, fy);
            CheckScreenshotPoint(a, tx, ty);
            // both ends are input destinations - the button goes down under (fx,fy) and comes up
            // under (tx,ty) - so either one can be the host window
            HostGuardPoint(fx, fy, "drag");
            HostGuardPoint(tx, ty, "drag");
            int steps = Math.Max(2, GetI(a, "steps", 25));
            int durMs = Math.Max(50, GetI(a, "durationMs", 350));
            AgentActing(a, "drag");
            CheckHumanInput();
            if (a.ContainsKey("expectHwnd")) {
                HostGuardNamed(a, "drag");
                FocusReport(a, true);
            }
            CheckDragStart(a, fx, fy);
            AnimatedMove(fx, fy, GetI(a, "moveDurationMs", 250));
            Thread.Sleep(80);
            CheckHumanInput();
            POINT startPoint;
            if (!Native.GetCursorPos(out startPoint) || Dist(startPoint, fx, fy) > 2)
                throw DragPrecondition("DRAG_START_MISSED", "The pointer did not reach the measured drag start within two screen pixels.");
            IntPtr startWindow = CheckDragStart(a, startPoint.X, startPoint.Y);
            Dictionary<string, object> startCursor = CursorSnapshot();
            Dictionary<string, object> cursorCheck = CheckDragCursor(GetS(a, "expectCursor", ""), startCursor);
            CheckScreenshotPoint(a, fx, fy);
            CheckScreenshotPoint(a, tx, ty);
            using (GuardReceiver(startWindow, InputWindowPid(startWindow), false))
                SendMouse(Native.MOUSEEVENTF_LEFTDOWN, 0, 0, 0);
            Thread.Sleep(80);
            POINT probe0; Native.GetCursorPos(out probe0);
            if (Dist(probe0, fx, fy) > 24)
            {
                _positionCorrections++; CheckHumanInput();
                AnimatedMove(fx, fy, 150); // tolerate and re-anchor instead of aborting
            }
            Stopwatch sw = Stopwatch.StartNew();
            for (int i = 1; i <= steps; i++)
            {
                double t = Math.Min(1.0, (double)sw.ElapsedMilliseconds / durMs);
                double e = t < 0.5 ? 2 * t * t : 1 - Math.Pow(-2 * t + 2, 2) / 2; // easeInOutQuad
                int ix = fx + (int)((tx - fx) * e), iy = fy + (int)((ty - fy) * e);
                int ax, ay; ToAbs(ix, iy, out ax, out ay);
                SendMouse(Native.MOUSEEVENTF_MOVE | Native.MOUSEEVENTF_ABSOLUTE | Native.MOUSEEVENTF_VIRTUALDESK, ax, ay, 0);
                POINT cur; Native.GetCursorPos(out cur);
                if (Dist(cur, ix, iy) > 24)
                {
                    _positionCorrections++; CheckHumanInput();
                    int rx, ry; ToAbs(ix, iy, out rx, out ry); // re-anchor, keep dragging
                    SendMouse(Native.MOUSEEVENTF_MOVE | Native.MOUSEEVENTF_ABSOLUTE | Native.MOUSEEVENTF_VIRTUALDESK, rx, ry, 0);
                }
                Thread.Sleep(Math.Max(4, durMs / steps));
            }
            Thread.Sleep(60);
            SendMouse(Native.MOUSEEVENTF_LEFTUP, 0, 0, 0);
            POINT p; Native.GetCursorPos(out p);
            CheckHumanInput();
            return Dict("x", p.X, "y", p.Y, "positionCorrections", _positionCorrections,
                "dragStarted", true, "startCursor", startCursor, "cursorCheck", cursorCheck, "startHwnd", startWindow.ToInt64(),
                "effectVerified", false, "note", "Input sequence completed. Cursor/window checks do not prove that a handle moved; verify the intended UI change.");
        }

        static Dictionary<string, object> Scroll(Dictionary<string, object> a)
        {
            int x = GetI(a, "x", 0), y = GetI(a, "y", 0);
            CheckScreenshotPoint(a, x, y);
            string dir = GetS(a, "direction", "down");
            int lines = Math.Max(1, Math.Min(30, GetI(a, "lines", 3)));
            uint flag = (dir == "left" || dir == "right") ? Native.MOUSEEVENTF_HWHEEL : Native.MOUSEEVENTF_WHEEL;
            int sign = (dir == "up" || dir == "left") ? 1 : -1;
            // the wheel is delivered to the window under the CURSOR: at (x,y) when the caller gave
            // a point, otherwise wherever the pointer already happens to be
            if (a.ContainsKey("x") && a.ContainsKey("y")) HostGuardPoint(GetI(a, "x", 0), GetI(a, "y", 0), "scroll");
            else HostGuardCursor("scroll");
            AgentActing(a, "scroll");
            if (a.ContainsKey("x") && a.ContainsKey("y")) Move(a);
            IntPtr scrollTarget = InputPointReceiver();
            if (_stickyHwnd != IntPtr.Zero && scrollTarget != _stickyHwnd && !SameInputFamily(_stickyHwnd, scrollTarget))
                throw InputInterrupted("INPUT_TARGET_CHANGED", "Scroll receiver differs from the observed target. No wheel input was sent.");
            using (GuardReceiver(scrollTarget, InputWindowPid(scrollTarget), false)) {
                for (int i = 0; i < lines; i++) {
                    CheckScreenshotPoint(a, x, y);
                    SendMouse(flag, 0, 0, unchecked((uint)(sign * (int)Native.WHEEL_DELTA)));
                    Thread.Sleep(25);
                }
            }
            POINT p; Native.GetCursorPos(out p);
            return Dict("x", p.X, "y", p.Y, "actionHwnd", TopLevel(scrollTarget).ToInt64());
        }

        // Physical ownership is checked before focus or input, for every action.

        /// The sticky target IS the window the agent is working in, so an input op must not be
        /// delivered to whatever happens to be in front. Windows' foreground lock makes this the
        /// single most common cause of "the click / the typing did nothing at all" — the agent
        /// usually only notices several steps later, from a screenshot.
        ///
        /// 2026-09-13: the host re-takes the foreground every time an image is rendered, so this
        /// stopped being a manual step. Every input op re-asserts the target itself and reports it.
        static string _lastRefocus = null;
        static string EnsureTargetForeground()
        {
            IntPtr want = _stickyHwnd;
            if (want == IntPtr.Zero || !Native.IsWindow(want)) return null;
            if (IsForeground(want)) return null;
            string how = RefocusWindow(want, true);
            if (how != null && !IsForeground(want)) how = null;   // it claimed success but did not
            return how;
        }

        static void AgentActing(Dictionary<string, object> a, string op)
        {
            Panic.Check(op);
            CheckHumanInput();
            // Re-assert the target window before any op whose input goes to the FOREGROUND. Not for
            // `activate`/`windowOp` (they are deliberately changing windows) nor for ops that drive
            // nothing (clipWrite / calibrate / indicator).
            if (op == "click" || op == "move" || op == "drag" || op == "scroll" ||
                op == "key" || op == "type" || op == "selectRange" || op == "shiftClick" || op == "uiaAct")
            {
                _lastRefocus = GetB(a, "strictHwnd", false) || GetS(a, "shotGeometry", null) != null
                    ? null : EnsureTargetForeground();
            }
            // Validation and focus readback do not own input. The first real mutation
            // or SendInput opens the actual scope and its deep-blue cue.
        }

        static Dictionary<string, object> Indicator(Dictionary<string, object> a)
        {
            if (a.ContainsKey("hold"))
            {
                SceneControl.SetHolding(GetB(a, "hold", false));
                if (SceneControl.Holding) Glow.Reveal();
                if (Panic.CycleLit && !Panic.Exited) Glow.Thinking(0);
                return Dict("holding", Glow.Holding, "cycleActive", Panic.CycleLit && !Panic.Exited,
                    "indicator", Glow.Holding ? "holding" : "free");
            }
            bool on = GetB(a, "on", true);
            bool soft = GetB(a, "soft", false);
            if (on) { Glow.Enabled = true; Glow.Touch(GetI(a, "ms", 30000)); }
            else if (soft) Glow.Off();    // legacy slow ease-out, kept for callers that want a fade
            else Glow.Kill();             // default: vanish instantly, identical to the brake
            return Dict("indicator", on ? "on" : "off", "enabled", Glow.Enabled, "hard", !on && !soft);
        }

        // ---------- declarative range selection ----------
        // Drag-select is fragile by nature: the pointer must hold the button while the view
        // auto-scrolls, so the end of the range depends on drag duration, edge distance and
        // where the drag happened to start — the reason a "select section 1.4" attempt could
        // land inside the next section. This op replaces the drag with the classic
        // anchor + shift-click idiom:
        //   1. click once on the START ("the anchor") — a collapsed caret, nothing selected;
        //   2. scroll freely until the END is visible — a caret survives scrolling, unlike a
        //      live drag that needs the view to stay put;
        //   3. hold SHIFT and click the END — the selection extends exactly from the anchor.
        // Both ends are ordinary, precisely clickable points, so the boundaries are exact.
        static Dictionary<string, object> SelectRange(Dictionary<string, object> a)
        {
            int fx = GetI(a, "fromX", int.MinValue), fy = GetI(a, "fromY", int.MinValue);
            int tx = GetI(a, "toX", int.MinValue), ty = GetI(a, "toY", int.MinValue);
            if (fx == int.MinValue || fy == int.MinValue || tx == int.MinValue || ty == int.MinValue)
                throw new Exception("fromX,fromY,toX,toY required");
            // both ends receive a click (the anchor, then shift+click), so check both
            HostGuardPoint(fx, fy, "selectRange");
            HostGuardPoint(tx, ty, "selectRange");
            int fromClicks = Math.Max(1, Math.Min(3, GetI(a, "fromClicks", 1)));
            int toClicks = Math.Max(1, Math.Min(3, GetI(a, "toClicks", 1)));
            int dur = Math.Max(60, GetI(a, "moveDurationMs", 200));
            int scrollClicks = GetI(a, "scrollClicks", 0);
            int scrollAtX = GetI(a, "scrollAtX", tx), scrollAtY = GetI(a, "scrollAtY", ty);
            int settle = Math.Max(40, GetI(a, "settleMs", 110));
            // the wheel may be aimed at a point of its own (scrollAtX/scrollAtY) rather than at an
            // endpoint, and that pixel is a victim too
            if (scrollClicks != 0) HostGuardPoint(scrollAtX, scrollAtY, "selectRange");

            AgentActing(a, "selectRange");
            CheckHumanInput();

            // 1) anchor
            AnimatedMove(fx, fy, dur);
            Thread.Sleep(settle);
            ClickTimes(fromClicks);
            Thread.Sleep(settle);

            // 2) scroll without touching the selection
            if (scrollClicks != 0)
            {
                AnimatedMove(scrollAtX, scrollAtY, dur);
                uint flag = Native.MOUSEEVENTF_WHEEL;
                int sign = scrollClicks > 0 ? -1 : 1;
                for (int i = 0; i < Math.Abs(scrollClicks); i++)
                {
                    SendMouse(flag, 0, 0, unchecked((uint)(sign * (int)Native.WHEEL_DELTA)));
                    Thread.Sleep(28);
                }
                Thread.Sleep(settle);
            }

            // 3) extend to the far end with SHIFT held
            AnimatedMove(tx, ty, dur);
            Thread.Sleep(settle);
            SendKey(0x10, false);            // VK_SHIFT down
            Thread.Sleep(40);
            ClickTimes(toClicks);
            Thread.Sleep(40);
            SendKey(0x10, true);             // VK_SHIFT up
            Thread.Sleep(settle);
            CheckHumanInput();
            return Dict("anchor", PtDict(fx, fy), "focus", PtDict(tx, ty),
                        "fromClicks", fromClicks, "toClicks", toClicks, "scrollClicks", scrollClicks);
        }

        // Shift+click: the missing half of the anchor idiom. A plain click sets the anchor,
        // scrolling moves the view without disturbing it, and this extends the selection to
        // the clicked point. Composing these three is far more debuggable than one long drag,
        // because every step can be verified with a screenshot before the next one runs.
        static Dictionary<string, object> ShiftClick(Dictionary<string, object> a)
        {
            int x = GetI(a, "x", int.MinValue), y = GetI(a, "y", int.MinValue);
            if (x == int.MinValue || y == int.MinValue) throw new Exception("x,y required");
            Rectangle witness = VerificationSampleRegion(a, x, y, new Rectangle(
                Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN), Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN),
                Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN), Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN)));
            HostGuardPoint(x, y, "shiftClick");
            POINT targetPoint; targetPoint.X = x; targetPoint.Y = y;
            IntPtr targetWindow = TopLevel(Native.WindowFromPoint(targetPoint));
            if (targetWindow == IntPtr.Zero) throw InputInterrupted("INPUT_TARGET_CHANGED", "Shift-click target is unavailable; no input sent.");
            uint targetPid = InputWindowPid(targetWindow);
            int clicks = Math.Max(1, Math.Min(3, GetI(a, "clicks", 1)));
            AgentActing(a, "shiftClick");
            CheckHumanInput();
            AnimatedMove(x, y, Math.Max(60, GetI(a, "moveDurationMs", 200)));
            Thread.Sleep(GetI(a, "settleMs", 90));
            byte[] before = a.ContainsKey("verificationRegion") ? FrameSignatureRect(witness.X, witness.Y, witness.Width, witness.Height, 8) : null;
            using (GuardReceiver(targetWindow, targetPid, false)) {
                SendKey(0x10, false);            // VK_SHIFT down
                Thread.Sleep(40);
                ClickTimes(clicks);
                Thread.Sleep(40);
                SendKey(0x10, true);             // VK_SHIFT up
            }
            Thread.Sleep(GetI(a, "settleMs", 90));
            CheckHumanInput();
            var result = Dict("x", x, "y", y, "clicks", clicks);
            if (a.ContainsKey("verificationRegion")) {
                EndActuationForReadback();
                Thread.Sleep(240);
                byte[] after = FrameSignatureRect(witness.X, witness.Y, witness.Width, witness.Height, 8);
                CheckHumanInput();
                AddPixelVerification(result, a, witness, before, after);
            }
            return result;
        }

        static void ClickTimes(int n)
        {
            for (int i = 0; i < n; i++)
            {
                SendMouse(Native.MOUSEEVENTF_LEFTDOWN, 0, 0, 0);
                Thread.Sleep(28);
                SendMouse(Native.MOUSEEVENTF_LEFTUP, 0, 0, 0);
                if (i < n - 1) Thread.Sleep(70);
            }
        }

        // ---------- frame-difference helpers: pick the RIGHT moment to screenshot ----------
        // Capturing a half-loaded page burns a whole vision round-trip, and a fixed sleep is
        // either too short (skeleton UI) or too long (dead time). These two ops decide from
        // the pixels themselves:
        //   waitStable — the screen stopped changing  -> safe to capture
        //   waitChange — the screen changed at all     -> the click actually did something
        // Both sample a coarse luminance signature (every `step`-th pixel) so a poll costs
        // ~40 ms instead of a full screenshot.
        static byte[] FrameSignature(int step)
        {
            int vx = Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN);
            int vy = Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN);
            int vw = Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN);
            int vh = Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN);
            IntPtr screen = Native.GetDC(IntPtr.Zero);
            IntPtr mem = Native.CreateCompatibleDC(screen);
            Native.BITMAPINFO bmi = new Native.BITMAPINFO();
            bmi.bmiHeader.biSize = (uint)Marshal.SizeOf(typeof(Native.BITMAPINFOHEADER));
            bmi.bmiHeader.biWidth = vw; bmi.bmiHeader.biHeight = -vh;
            bmi.bmiHeader.biPlanes = 1; bmi.bmiHeader.biBitCount = 32; bmi.bmiHeader.biCompression = 0;
            IntPtr bits;
            IntPtr dib = Native.CreateDIBSection(screen, ref bmi, 0, out bits, IntPtr.Zero, 0);
            if (dib == IntPtr.Zero) { Native.DeleteDC(mem); Native.ReleaseDC(IntPtr.Zero, screen); return null; }
            IntPtr old = Native.SelectObject(mem, dib);
            Native.BitBlt(mem, 0, 0, vw, vh, screen, vx, vy, 0x00CC0020 | 0x40000000);
            int n = ((vw - 1) / step + 1) * ((vh - 1) / step + 1);
            byte[] sig = new byte[n];
            int k = 0;
            for (int y = 0; y < vh; y += step)
                for (int x = 0; x < vw; x += step)
                {
                    int off = (y * vw + x) * 4;
                    int b = Marshal.ReadByte(bits, off);
                    int g = Marshal.ReadByte(bits, off + 1);
                    int r = Marshal.ReadByte(bits, off + 2);
                    sig[k++] = (byte)((r * 3 + g * 6 + b) / 10);
                }
            Native.SelectObject(mem, old);
            Native.DeleteObject(dib); Native.DeleteDC(mem); Native.ReleaseDC(IntPtr.Zero, screen);
            return sig;
        }

        static double SigDiffPct(byte[] a, byte[] b, int threshold)
        {
            if (a == null || b == null || a.Length != b.Length || a.Length == 0) return 100;
            int diff = 0;
            for (int i = 0; i < a.Length; i++)
            {
                int d = a[i] - b[i];
                if (d < 0) d = -d;
                if (d > threshold) diff++;
            }
            return 100.0 * diff / a.Length;
        }

        /// Same idea as FrameSignature, but over an arbitrary screen RECTANGLE.
        ///
        /// This is what makes a CACHED element map safe to reuse without another screenshot:
        /// re-hash the window's interior and compare with the hash taken when the map was built.
        /// The caller insets the rectangle (`insetPct`) precisely so the breathing blue activity
        /// border — painted along the SCREEN edges, over everything — can never make a static
        /// window look "changed".
        static byte[] FrameSignatureRect(int rx, int ry, int rw, int rh, int step)
        {
            return rw <= 16 || rh <= 16 ? null : CaptureRegionSamples(rx, ry, rw, rh, step);
        }

        static byte[] CaptureRegionSamples(int rx, int ry, int rw, int rh, int step)
        {
            if (rw <= 0 || rh <= 0) return null;
            IntPtr screen = Native.GetDC(IntPtr.Zero);
            IntPtr mem = Native.CreateCompatibleDC(screen);
            Native.BITMAPINFO bmi = new Native.BITMAPINFO();
            bmi.bmiHeader.biSize = (uint)Marshal.SizeOf(typeof(Native.BITMAPINFOHEADER));
            bmi.bmiHeader.biWidth = rw; bmi.bmiHeader.biHeight = -rh;
            bmi.bmiHeader.biPlanes = 1; bmi.bmiHeader.biBitCount = 32; bmi.bmiHeader.biCompression = 0;
            IntPtr bits;
            IntPtr dib = Native.CreateDIBSection(screen, ref bmi, 0, out bits, IntPtr.Zero, 0);
            if (dib == IntPtr.Zero) { Native.DeleteDC(mem); Native.ReleaseDC(IntPtr.Zero, screen); return null; }
            IntPtr old = Native.SelectObject(mem, dib);
            if (!Native.BitBlt(mem, 0, 0, rw, rh, screen, rx, ry, 0x00CC0020 | 0x40000000)) {
                Native.SelectObject(mem, old);
                Native.DeleteObject(dib); Native.DeleteDC(mem); Native.ReleaseDC(IntPtr.Zero, screen);
                return null;
            }
            int n = ((rw - 1) / step + 1) * ((rh - 1) / step + 1);
            byte[] sig = new byte[n];
            int k = 0;
            for (int y = 0; y < rh && k < n; y += step)
                for (int x = 0; x < rw && k < n; x += step)
                {
                    int off = (y * rw + x) * 4;
                    int b = Marshal.ReadByte(bits, off), g = Marshal.ReadByte(bits, off + 1), r = Marshal.ReadByte(bits, off + 2);
                    sig[k++] = (byte)((r * 3 + g * 6 + b) / 10);
                }
            Native.SelectObject(mem, old);
            Native.DeleteObject(dib); Native.DeleteDC(mem); Native.ReleaseDC(IntPtr.Zero, screen);
            return sig;
        }

        /// `frameSig` — a cheap, image-free fingerprint of a window's interior.
        /// A change invalidates the cached snapshot. This sampled hash is not a semantic element identity.
        static Dictionary<string, object> FrameSigOp(Dictionary<string, object> a)
        {
            int step = Math.Max(4, GetI(a, "step", 16));
            int inset = Math.Max(0, Math.Min(40, GetI(a, "insetPct", 10)));
            IntPtr h = IntPtr.Zero;
            try { if (a.ContainsKey("hwnd") || a.ContainsKey("titleContains") || a.ContainsKey("titleExact")) h = FindHwnd(a); }
            catch { h = IntPtr.Zero; }
            if (h == IntPtr.Zero) h = TopLevel(Native.GetForegroundWindow());
            int rx, ry, rw, rh;
            if (h != IntPtr.Zero && Native.IsWindow(h))
            {
                RECT r; Native.GetWindowRect(h, out r);
                int w = r.Right - r.Left, ht = r.Bottom - r.Top;
                int ix = w * inset / 100, iy = ht * inset / 100;
                rx = r.Left + ix; ry = r.Top + iy; rw = w - 2 * ix; rh = ht - 2 * iy;
            }
            else
            {
                rx = Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN);
                ry = Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN);
                rw = Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN);
                rh = Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN);
                h = IntPtr.Zero;
            }
            byte[] sig = FrameSignatureRect(rx, ry, rw, rh, step);
            if (sig == null) throw new Exception("frame signature failed (region " + rw + "x" + rh + ")");
            ulong hash = 14695981039346656037UL;
            for (int i = 0; i < sig.Length; i++) { hash ^= sig[i]; hash *= 1099511628211UL; }
            uint pid = 0;
            if (h != IntPtr.Zero) Native.GetWindowThreadProcessId(h, out pid);
            // Identical pixels after moving a window must not validate old absolute coordinates.
            foreach (long value in new long[] { rx, ry, rw, rh, h.ToInt64(), pid })
                foreach (byte b in BitConverter.GetBytes(value)) { hash ^= b; hash *= 1099511628211UL; }
            return Dict(
                "sig", hash.ToString("x16"),
                "samples", sig.Length,
                "region", Dict("x", rx, "y", ry, "width", rw, "height", rh),
                "hwnd", h.ToInt64(),
                "pid", pid,
                "step", step);
        }

        /// Shared settle engine. PRIMARY: stop when the frame signature stops changing.
        /// FALLBACK (so a slow or never-quiet page can never stall the loop): a hard cap;
        /// when it trips we also extrapolate how much longer the screen *would* have needed,
        /// so the caller can decide to re-shoot instead of guessing blindly.
        static bool SettleSampleWait(int capMs, int stableMs, int pollMs, double diffPct, Func<byte[]> sample,
                                     out int waitedMs, out double lastDiff, out int estimateMs)
        {
            long t0 = NowMs();
            byte[] prev = sample();
            long stableSince = NowMs();
            lastDiff = 100.0;
            estimateMs = 0;
            double prevDiff = -1;
            while (NowMs() - t0 < capMs)
            {
                Thread.Sleep(pollMs);
                byte[] cur = sample();
                double d = SigDiffPct(prev, cur, 8);
                prev = cur;
                lastDiff = d;
                if (d <= diffPct)
                {
                    if (NowMs() - stableSince >= stableMs)
                    {
                        waitedMs = (int)(NowMs() - t0);
                        estimateMs = 0;
                        return true;
                    }
                }
                else
                {
                    // decay estimate: how fast is the changing area shrinking?
                    if (prevDiff >= 0 && prevDiff > d)
                    {
                        double perMs = (prevDiff - d) / Math.Max(1, pollMs);
                        if (perMs > 0) estimateMs = (int)Math.Min(4000, (d - diffPct) / perMs);
                    }
                    stableSince = NowMs();
                }
                prevDiff = d;
            }
            waitedMs = (int)(NowMs() - t0);
            return false;
        }

        // Explicit window scope excludes unrelated desktop animation without loosening the
        // change threshold. A moved/minimized/replaced window invalidates the observation.
        static WindowFrames OpenWaitSurface(Dictionary<string, object> args)
        {
            IntPtr h = new IntPtr(GetI(args, "hwnd", 0));
            if (h == IntPtr.Zero) return null;
            ValidateCaptureTarget(args, h);
            RECT r;
            if (ScreenshotGeometry(h, out r) == null) throw new Exception("WAIT_TARGET_UNAVAILABLE: window closed or minimized");
            return new WindowFrames(h, r);
        }
        static Func<byte[]> WaitSampler(Dictionary<string, object> a, WindowFrames frames, int step, out object scope,
            out int rx, out int ry, out int rw, out int rh)
        {
            if (frames == null) {
                rx = Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN); ry = Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN);
                rw = Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN); rh = Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN);
                scope = Dict("kind", "virtual-desktop", "region", Dict("x", rx, "y", ry, "width", rw, "height", rh));
                return delegate { return FrameSignature(step); };
            }
            IntPtr h = new IntPtr(GetI(a, "hwnd", 0)); RECT rect;
            string geometry = ScreenshotGeometry(h, out rect);
            if (geometry == null || rect.Left != frames.WindowBounds.Left || rect.Top != frames.WindowBounds.Top ||
                rect.Right != frames.WindowBounds.Right || rect.Bottom != frames.WindowBounds.Bottom)
                throw new Exception("WAIT_TARGET_CHANGED: window moved while opening capture");
            rx = frames.Bounds.Left; ry = frames.Bounds.Top; rw = frames.Bounds.Right-rx; rh = frames.Bounds.Bottom-ry;
            scope = Dict("kind", "window", "hwnd", h.ToInt64(), "captureBackend", "windows-graphics-capture",
                "region", Dict("x", rx, "y", ry, "width", rw, "height", rh));
            return delegate {
                ValidateCaptureTarget(a, h);
                if (geometry == null || ScreenshotGeometry(h, out rect) != geometry)
                    throw new Exception("WAIT_TARGET_CHANGED: window identity or bounds changed during sampling; requery before waiting again");
                return frames.Sample();
            };
        }

        /// Bounding box (absolute screen px) of every signature cell that differs beyond the
        /// threshold — "where did it change", not just "did it" (test report 2026-11-04: a
        /// 0.344% diff cannot distinguish a sent message from a blinking caret without this).
        static int[] SigDiffBounds(byte[] a, byte[] b, int threshold, int cols, int step, int rx, int ry)
        { return SampleDiffBounds(a, b, threshold, cols, step, rx, ry, 1); }

        static int[] SampleDiffBounds(byte[] a, byte[] b, int threshold, int cols, int step, int rx, int ry, int channels)
        {
            if (a == null || b == null || a.Length != b.Length || cols <= 0) return null;
            int minX = -1, minY = -1, maxX = -1, maxY = -1;
            for (int i = 0; i < a.Length; i++)
            {
                int d = a[i] - b[i];
                if (d < 0) d = -d;
                if (d <= threshold) continue;
                int cell = i / channels, c = cell % cols, r = cell / cols;
                if (minX < 0 || c < minX) minX = c;
                if (c > maxX) maxX = c;
                if (minY < 0 || r < minY) minY = r;
                if (r > maxY) maxY = r;
            }
            if (minX < 0) return null;
            return new int[] { rx + minX * step, ry + minY * step,
                (maxX - minX + 1) * step, (maxY - minY + 1) * step };
        }

        static Dictionary<string, object> WaitStable(Dictionary<string, object> a)
        {
            using (var frames = OpenWaitSurface(a)) return WaitStable(a, frames);
        }

        static Dictionary<string, object> WaitStable(Dictionary<string, object> a, WindowFrames frames)
        {
            int capMs = Math.Max(400, GetI(a, "timeoutMs", 8000));
            int stableMs = Math.Max(150, GetI(a, "stableMs", 600));
            int pollMs = Math.Max(120, GetI(a, "pollMs", 240));
            int step = Math.Max(4, Math.Min(64, GetI(a, "step", 8)));
            double diffPct = GetD(a, "diffPct", 0.30);
            int waited, estimate; double lastDiff;
            int rx, ry, rw, rh;
            if (frames != null) step = 4;
            object scope; Func<byte[]> sample = WaitSampler(a, frames, step, out scope, out rx, out ry, out rw, out rh);
            bool smallContinuous = true;
            int pairs = 0;
            if (frames != null) {
                var read = sample; byte[] previous = null;
                sample = delegate {
                    var pixels = read();
                    if (previous != null && smallContinuous) {
                        double delta = SigDiffPct(previous, pixels, 8);
                        smallContinuous = delta > 0 && delta < 1; pairs++;
                    }
                    previous = pixels; return pixels;
                };
            }
            bool ok = SettleSampleWait(capMs, stableMs, pollMs, diffPct, sample, out waited, out lastDiff, out estimate);
            if (!ok && frames != null && waited >= 2400 && pairs >= 6 && smallContinuous)
                return Dict("stable", true, "waitedMs", waited, "lastDiffPct", Math.Round(lastDiff, 3),
                    "scope", scope, "estimateMs", 0, "caretSteady", true, "note", "small continuous differences consistent with a blinking caret");
            if (!ok && frames == null)
            {
                // CARET / BLINK DETECTION (test report 2026-11-04): a blinking caret is a ~1-2 Hz
                // periodic sub-percent change that never settles — Notepad burned the full 8 s cap
                // on lastDiffPct 0.388%. Probe one extra window (~2.4 s covers several blink
                // cycles): if EVERY consecutive diff is tiny but nonzero, the only motion is the
                // caret — call it stable and say exactly why.
                int probes = Math.Max(6, 2400 / pollMs);
                byte[] prev = sample();
                double max = 0; bool zero = false, large = false;
                for (int i = 0; i < probes; i++)
                {
                    Thread.Sleep(pollMs);
                    byte[] cur = sample();
                    double d = SigDiffPct(prev, cur, 8);
                    prev = cur;
                    if (d == 0) zero = true;
                    if (d > 1.0) large = true;
                    if (d > max) max = d;
                }
                if (!large && !zero && max < 1.0)
                    return Dict("stable", true, "waitedMs", waited, "lastDiffPct", Math.Round(max, 3),
                        "estimateMs", estimate, "scope", scope, "caretSteady", true,
                        "note", "the only sampled motion is a small periodic change consistent with a blinking caret (~1-2 Hz); treated as stable. lastDiffPct here is the LARGEST probe difference. This still does not verify task completion.");
            }
            return Dict("stable", ok, "waitedMs", waited, "lastDiffPct", Math.Round(lastDiff, 3),
                        "estimateMs", estimate, "scope", scope,
                        "note", ok ? "sampled pixels settled; this does not verify task completion"
                                   : "cap reached; sampled pixels did not settle. lastDiffPct is only the final pair. Inspect target state; persistent animation may require UIA readback instead of another pixel wait.");
        }

        static Dictionary<string, object> WaitChange(Dictionary<string, object> a)
        {
            using (var frames = OpenWaitSurface(a)) return WaitChange(a, frames);
        }

        static Dictionary<string, object> WaitChange(Dictionary<string, object> a, WindowFrames frames)
        {
            int timeoutMs = Math.Max(300, GetI(a, "timeoutMs", 6000));
            int pollMs = Math.Max(100, GetI(a, "pollMs", 220));
            int step = Math.Max(4, Math.Min(64, GetI(a, "step", 8)));
            double diffPct = GetD(a, "diffPct", 0.30);
            int rx, ry, rw, rh;
            if (frames != null) step = 4;
            object scope; Func<byte[]> sample = WaitSampler(a, frames, step, out scope, out rx, out ry, out rw, out rh);
            byte[] first = sample();
            long t0 = NowMs();
            int samples = 0;
            int cols = (rw - 1) / step + 1;
            while (NowMs() - t0 < timeoutMs)
            {
                Thread.Sleep(pollMs);
                byte[] cur = sample();
                samples++;
                double d = SigDiffPct(first, cur, 8);
                if (d > diffPct)
                {
                    // WHERE it changed (test report 2026-11-04): 0.344% cannot tell a sent
                    // message from a caret blink; the bounding box can — input area vs caret.
                    int[] bounds = SampleDiffBounds(first, cur, 8, cols, step, rx, ry, frames == null ? 1 : 3);
                    Dictionary<string, object> hit = Dict("changed", true, "afterMs", NowMs() - t0,
                        "diffPct", Math.Round(d, 3), "samples", samples, "scope", scope);
                    if (bounds != null && frames != null) {
                    bounds[2] = Math.Min(bounds[2], rx + rw - bounds[0]);
                    bounds[3] = Math.Min(bounds[3], ry + rh - bounds[1]);
                }
                if (bounds != null) hit["changeBounds"] = Dict("x", bounds[0], "y", bounds[1], "width", bounds[2], "height", bounds[3]);
                    return hit;
                }
            }
            return Dict("changed", false, "afterMs", NowMs() - t0, "samples", samples, "scope", scope,
                        "note", "no sampled pixel change exceeded the threshold; inspect task state before retrying a write");
        }

        // ---------- calibration / self-test ----------
        // The whole vision loop rests on one invariant: "the pixel the model SEES in a
        // screenshot is the pixel SendInput TARGETS". These two ops measure it —
        // selftest numerically (non-intrusive, pointer never moves), calibrate both
        // numerically and visually (a cursor-marked crop centred on a known coordinate,
        // so a vision model can confirm the pointer is drawn exactly where it claims).
        static Dictionary<string, object> SelfTest(Dictionary<string, object> a)
        {
            POINT before; Native.GetCursorPos(out before);
            // probe the input path WITHOUT disturbing the user: absolute-move to where
            // the pointer already is, then check SendInput's own return value.
            int ax, ay; ToAbs(before.X, before.Y, out ax, out ay);
            INPUT probe = new INPUT();
            probe.type = Native.INPUT_MOUSE;
            probe.u.mi.dx = ax; probe.u.mi.dy = ay;
            probe.u.mi.dwFlags = Native.MOUSEEVENTF_MOVE | Native.MOUSEEVENTF_ABSOLUTE | Native.MOUSEEVENTF_VIRTUALDESK;
            CheckHumanInput();
            probe.u.mi.dwExtraInfo = Panic.OwnMagic;
            uint sent = SendTrackedInput(new INPUT[] { probe });
            // GetLastError is only meaningful when the call FAILED: a successful SendInput
            // leaves whatever code the thread carried before, which we saw reported as a
            // bogus "win32Error 1008" next to inputInjection:"ok". Report 0 on success.
            int err = sent == 1 ? 0 : Marshal.GetLastWin32Error();
            string msg = "";
            try { if (err != 0) msg = new System.ComponentModel.Win32Exception(err).Message; } catch { }
            Thread.Sleep(30);
            POINT after; Native.GetCursorPos(out after);
            int expected = IntPtr.Size == 8 ? 40 : 28;
            bool ok = sent == 1 && InputCbSize == expected && _dpiNote.StartsWith("PerMonitorV2");
            return Dict(
                "inputInjection", sent == 1 ? "ok" : "FAILED",
                "sendInputReturn", sent,
                "win32Error", err,
                "win32Message", msg,
                "inputCbSize", InputCbSize,
                "inputCbSizeExpected", expected,
                "process64", IntPtr.Size == 8,
                "dpiAwareness", _dpiNote,
                "virtualScreen", VirtualScreenDict(),
                "monitors", Native.GetSystemMetrics(Native.SM_CMONITORS),
                "cursorBefore", PtDict(before.X, before.Y),
                "cursorAfter", PtDict(after.X, after.Y),
                "cursorStable", Dist(before, after.X, after.Y) <= 1,
                "healthy", ok,
                "hint", ok ? "input path healthy; screenshots, UIA rects and click coordinates share one pixel space"
                           : "input path BROKEN (see win32Error / inputCbSize / dpiAwareness)");
        }

        static Dictionary<string, object> Calibrate(Dictionary<string, object> a)
        {
            int tol = Math.Max(0, GetI(a, "tolerancePx", 2));
            int dur = Math.Max(60, GetI(a, "moveDurationMs", 220));
            bool restore = GetB(a, "restore", true);
            // fullSweep is OPT-IN on purpose (2026-09-12): the first version always toured
            // the four corners + centre, which the user experienced as "the mouse is flying
            // all over my screen". A calibration run must be almost invisible by default.
            bool fullSweep = GetB(a, "fullSweep", false);
            int span = Math.Max(40, Math.Min(200, GetI(a, "spanPx", 55)));   // local-cross radius
            int margin = Math.Max(80, Math.Min(700, GetI(a, "margin", 220)));
            int vx = Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN);
            int vy = Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN);
            int vw = Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN);
            int vh = Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN);
            POINT origin; Native.GetCursorPos(out origin);
            AgentActing(a, "calibrate");
            long startedAt = NowMs();

            List<int[]> targets = new List<int[]>();
            string mode;
            if (fullSweep)
            {
                mode = "full-sweep";
                targets.Add(new int[] { vx + vw / 8, vy + vh / 8 });
                targets.Add(new int[] { vx + vw - vw / 8, vy + vh / 8 });
                targets.Add(new int[] { vx + vw - vw / 8, vy + vh - vh / 8 });
                targets.Add(new int[] { vx + vw / 8, vy + vh - vh / 8 });
                targets.Add(new int[] { vx + vw / 2, vy + vh / 2 });
            }
            else
            {
                // default: a cross of ±span px around wherever the pointer already is, kept
                // away from the screen edges. Measures the exact same mapping, disturbs nothing.
                mode = "local-cross";
                int cx = Math.Min(Math.Max(origin.X, vx + span), vx + vw - span);
                int cy = Math.Min(Math.Max(origin.Y, vy + span), vy + vh - span);
                targets.Add(new int[] { cx + span, cy });
                targets.Add(new int[] { cx - span, cy });
                targets.Add(new int[] { cx, cy + span });
                targets.Add(new int[] { cx, cy - span });
            }

            List<object> probes = new List<object>();
            int maxErr = 0;
            bool humanAbort = false;
            foreach (int[] t in targets)
            {
                // if the user has taken the mouse, stop at once and do NOT drag it back
                CheckHumanInput();
                AnimatedMove(t[0], t[1], dur);
                Thread.Sleep(70);
                // Record where we put it, otherwise CountSpontaneousMove() has no reference
                // point and the human-takeover abort below can never fire (it would be dead code).
                CheckHumanInput();
                POINT p; Native.GetCursorPos(out p);
                int e = Dist(p, t[0], t[1]);
                if (e > maxErr) maxErr = e;
                probes.Add(Dict("want", PtDict(t[0], t[1]), "got", PtDict(p.X, p.Y), "errPx", e));
            }

            // visual anchor: the pointer is on the last target right now — photograph it.
            int ax2 = targets[targets.Count - 1][0], ay2 = targets[targets.Count - 1][1];
            int rx = ax2 - margin, ry = ay2 - margin;
            object img = null; object mime = null;
            try
            {
                Dictionary<string, object> shot = Capture(Dict(
                    "x", rx, "y", ry, "width", margin * 2, "height", margin * 2,
                    "cursor", true, "quality", 92, "maxWidth", 0, "clamp", true));
                img = shot["image"]; mime = shot["mime"];
                object reg; if (shot.TryGetValue("region", out reg)) { rx = GetI((Dictionary<string, object>)reg, "x", rx); ry = GetI((Dictionary<string, object>)reg, "y", ry); }
            }
            catch (Exception ex) { mime = "error: " + ex.Message; }
            CheckHumanInput();
            // Never drag the pointer back while the user is holding the mouse.
            if (restore && !humanAbort) { AnimatedMove(origin.X, origin.Y, 180); Thread.Sleep(40); CheckHumanInput(); }

            return Dict(
                "mode", mode,
                "points", probes,
                "maxErrorPx", maxErr,
                "tolerancePx", tol,
                "inputPass", maxErr <= tol && !humanAbort,
                "humanAbort", humanAbort,
                "restoredPointer", restore && !humanAbort,
                "startedAt", startedAt,
                "finishedAt", NowMs(),
                "dpiAwareness", _dpiNote,
                "virtualScreen", VirtualScreenDict(),
                "visualAnchor", Dict(
                    "screenPoint", PtDict(ax2, ay2),
                    "region", Dict("x", rx, "y", ry, "width", margin * 2, "height", margin * 2),
                    "cursorPixelsInImage", Dict("x", ax2 - rx, "y", ay2 - ry),
                    "note", "the drawn pointer must sit exactly at cursorPixelsInImage in the returned image"),
                "image", img,
                "mime", mime);
        }

        static readonly Dictionary<string, ushort> KeyMap = BuildKeyMap();
        static Dictionary<string, ushort> BuildKeyMap()
        {
            Dictionary<string, ushort> d = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase);
            d["ctrl"] = 0x11; d["control"] = 0x11; d["shift"] = 0x10; d["alt"] = 0x12;
            d["win"] = 0x5B; d["lwin"] = 0x5B; d["rwin"] = 0x5C;
            d["enter"] = 0x0D; d["return"] = 0x0D; d["esc"] = 0x1B; d["escape"] = 0x1B;
            d["tab"] = 0x09; d["space"] = 0x20; d["bksp"] = 0x08; d["backspace"] = 0x08;
            d["delete"] = 0x2E; d["del"] = 0x2E; d["insert"] = 0x2D; d["ins"] = 0x2D;
            d["home"] = 0x24; d["end"] = 0x23; d["pgup"] = 0x21; d["pageup"] = 0x21;
            d["pgdn"] = 0x22; d["pagedown"] = 0x22;
            d["up"] = 0x26; d["down"] = 0x28; d["left"] = 0x25; d["right"] = 0x27;
            d["caps"] = 0x14; d["capslock"] = 0x14; d["apps"] = 0x5D;
            d["prtsc"] = 0x2C; d["printscreen"] = 0x2C; d["numlock"] = 0x90;
            d["plus"] = 0xBB; d["minus"] = 0xBD; d["comma"] = 0xBC; d["period"] = 0xBE;
            for (int i = 0; i <= 9; i++) d["numpad" + i] = (ushort)(0x60 + i);
            for (int i = 1; i <= 24; i++) d["f" + i] = (ushort)(0x6F + i);
            return d;
        }

        static ushort VkOf(string k)
        {
            ushort vk;
            if (KeyMap.TryGetValue(k, out vk)) return vk;
            if (k.Length == 1)
            {
                char c = k[0];
                if (c >= '0' && c <= '9') return (ushort)c;
                if (c >= 'a' && c <= 'z') return (ushort)char.ToUpper(c);
                if (c >= 'A' && c <= 'Z') return (ushort)c;
            }
            throw new Exception("unknown key: " + k);
        }
        static string NormalizeKeyCombo(string combo)
        {
            if (String.IsNullOrWhiteSpace(combo)) throw new Exception("key combo required");
            var ordered = new List<string>(); var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (string raw in combo.Split('+')) {
                string key = raw.Trim().ToLowerInvariant();
                if (key.Length == 0) throw new Exception("key combo contains an empty token; use plus for the + key");
                if ((key.StartsWith("kp_") || key.StartsWith("numpad_")) && key.Length == key.IndexOf('_') + 2 &&
                    key[key.Length - 1] >= '0' && key[key.Length - 1] <= '9')
                    key = "numpad" + key[key.Length - 1];
                switch (key) {
                    case "shift_l": key = "shift"; break;
                    case "alt_l": key = "alt"; break;
                    case "control_l": case "control": key = "ctrl"; break;
                    case "lwin": case "windows": case "meta": key = "win"; break;
                    case "return": key = "enter"; break;
                    case "escape": key = "esc"; break;
                    case "bksp": key = "backspace"; break;
                    case "del": key = "delete"; break;
                    case "ins": key = "insert"; break;
                    case "pageup": key = "pgup"; break;
                    case "pagedown": key = "pgdn"; break;
                    case "capslock": key = "caps"; break;
                    case "printscreen": key = "prtsc"; break;
                }
                VkOf(key); // parser and native dispatch accept the same key set
                if (seen.Add(key)) ordered.Add(key);
            }
            var result = new List<string>();
            foreach (string modifier in new string[] { "ctrl", "alt", "shift", "win", "rwin" })
                if (seen.Contains(modifier)) { result.Add(modifier); ordered.Remove(modifier); }
            result.AddRange(ordered);
            return String.Join("+", result);
        }

        static void SendKey(ushort vk, bool up)
        {
            INPUT inp = new INPUT();
            inp.type = Native.INPUT_KEYBOARD;
            inp.u.ki.wVk = vk; inp.u.ki.wScan = 0;
            inp.u.ki.dwFlags = (up ? Native.KEYEVENTF_KEYUP : 0) |
                (Panic.IsExtendedVk(vk) ? Native.KEYEVENTF_EXTENDEDKEY : 0);
            inp.u.ki.dwExtraInfo = Panic.OwnMagic;   // the hook must know this one is ours
            SendInputChecked(new INPUT[] { inp });
        }

        // Cleanup must bypass the stopped-input gate, but may send ONLY the scope's accepted downs.
        static void ReleaseKeyForCleanup(ushort vk)
        {
            lock (InputLock)
            {
                string key = "key:" + vk;
                bool owned = OwnedUps.ContainsKey(key);
                ReleaseOwnedKey(key);
                if (owned && OwnedUps.ContainsKey(key)) throw new Exception("Cleanup SendInput did not release the owned key.");
            }
        }
        static void WaitForKeyHold(int milliseconds)
        {
            var timer = Stopwatch.StartNew();
            while (true)
            {
                if (Panic.Exited || Panic.Engaged || Panic.Stopped)
                    throw new Exception("INTERRUPTED: keyboard chord stopped; releasing its accepted key downs.");
                CheckHumanInput();
                long remaining = milliseconds - timer.ElapsedMilliseconds;
                if (remaining <= 0) return;
                Thread.Sleep((int)Math.Min(10, remaining));
            }
        }

        static Dictionary<string, object> Key(Dictionary<string, object> a)
        {
            return KeyWithExpectedFocus(a, null);
        }

        static Dictionary<string, object> KeyWithExpectedFocus(Dictionary<string, object> a, AutomationElement expectedField)
        {
            if (_receiverCheck != null) _receiverCheck(); // nested paste may not silently repair a stolen receiver
            string combo = GetS(a, "combo", null);
            if (combo == null) throw new Exception("combo required (e.g. 'ctrl+shift+t', 'enter')");
            combo = NormalizeKeyCombo(combo);
            List<string> keys = new List<string>(combo.Split('+'));
            AgentActing(a, "key");
            // Keyboard input goes to the FOREGROUND window — re-assert the window the agent is
            // working in, and report which window actually received the keys.
            // A window the caller NAMED is re-asserted by FocusReport (foreground + titlebar
            // click), so it is refused first - a later refusal would already have driven it.
            HostGuardNamed(a, "key");
            Dictionary<string, object> focus = FocusReport(a, true);
            // Keystrokes are not addressed to a window at all: they land in the FOREGROUND one.
            // So the guard is asked AFTER FocusReport re-asserted the target - it then answers
            // about the window that will really receive the keys, not about whichever window
            // happened to be in front when the call arrived.
            HostGuardForeground("key");
            List<ushort> vks = new List<ushort>();
            foreach (string k in keys) { ushort vk = VkOf(k); if (!vks.Contains(vk)) vks.Add(vk); }
            bool windowManagement = WindowManagementChord.IsExact(combo);
            using (GuardWindowReceiver(new IntPtr(Convert.ToInt64(focus["hwnd"])), Convert.ToUInt32(focus["pid"]), true, GetB(a, "strictHwnd", false)))
            {
                if (windowManagement)
                    WindowManagementChord.Run(vks, SendKey, ReleaseKeyForCleanup,
                        delegate(ushort vk) { return (Native.GetAsyncKeyState(vk) & 0x8000) != 0; },
                        delegate { WaitForKeyHold(Math.Max(20, GetI(a, "holdMs", 60))); },
                        delegate { WaitForKeyHold(0); }, InvalidateKeyboardTarget);
                else
                    KeyboardChord.Run(vks, delegate(ushort vk, bool up) {
                            if (!up) RequireExpectedFocus(expectedField);
                            SendKey(vk, up);
                        }, ReleaseKeyForCleanup,
                        delegate(ushort vk) { return (Native.GetAsyncKeyState(vk) & 0x8000) != 0; },
                        delegate { WaitForKeyHold(Math.Max(20, GetI(a, "holdMs", 60))); });
            }
            EndActuationForReadback();
            Thread.Sleep(30);
            Dictionary<string, object> keyOut = AddFocusReadback(Dict("combo", combo), a, focus);
            if (windowManagement)
            {
                var after = (Dictionary<string, object>)keyOut["focusAfter"];
                keyOut["receiverChanged"] = Convert.ToInt64(focus["hwnd"]) != Convert.ToInt64(after["hwnd"]) ||
                    Convert.ToUInt32(focus["pid"]) != Convert.ToUInt32(after["pid"]);
                keyOut["reobserveRequired"] = true;
                keyOut["effectVerified"] = false;
                keyOut["hint"] = KeyboardReobserveHint;
            }
            if (_lastRefocus != null) keyOut["refocused"] = _lastRefocus;
            return keyOut;
        }

        static Dictionary<string, object> Type(Dictionary<string, object> a)
        {
            if (_receiverCheck != null) _receiverCheck();
            string text = GetS(a, "text", null);
            if (text == null) throw new Exception("text required");
            AgentActing(a, "type");
            // Same contract as `key`: re-assert the intended window, then say which window the
            // characters actually went to.
            HostGuardNamed(a, "type");
            Dictionary<string, object> focus = FocusReport(a, true);
            HostGuardForeground("type");   // same rule as `key`: the foreground window is the victim
            using (GuardWindowReceiver(new IntPtr(Convert.ToInt64(focus["hwnd"])), Convert.ToUInt32(focus["pid"]), true, GetB(a, "strictHwnd", false))) {
            // ...and whether whatever owns the focus can hold text at all. Typing into a control
            // with no editable pattern is silently discarded, or interpreted as shortcuts.
            string expectedToken = GetS(a, "expectTarget", null);
            AutomationElement expectedField = null;
            if (expectedToken != null) {
                string resolved; int scanned;
                expectedField = ResolveUiTarget(GetUiTarget(expectedToken), false, 6, 120, out resolved, out scanned);
                RequireExpectedFocus(expectedField);
            }
            string typeWarn = null;
            bool nonEditableButton = false;
            try
            {
                AutomationElement fe = AutomationElement.FocusedElement;
                if (fe != null && !Editable(fe))
                {
                    string ctl = "?";
                    try { if (fe.Current.ControlType != null) ctl = fe.Current.ControlType.ProgrammaticName.Replace("ControlType.", ""); } catch { }
                    typeWarn = "the focused element (\"" + Short(fe.Current.Name, 30) + "\", " + ctl +
                        ") exposes no editable pattern — the text may be discarded or read as shortcuts. Click the text field first.";
                    // Observed with Notepad's Add tab InvokePattern: activation succeeded, but
                    // focus stayed on the button and all characters were discarded. Refuse this
                    // known role before SendInput or clipboard writes. Unknown/custom editors
                    // retain the warning path, since absent UIA patterns alone prove nothing.
                    nonEditableButton = fe.Current.ControlType == ControlType.Button;
                }
            }
            catch { }
            if (nonEditableButton)
                throw NotDispatched("TYPE_FOCUS_NOT_EDITABLE",
                    "TYPE_FOCUS_NOT_EDITABLE: " + typeWarn +
                    " Use computer_uia_act focus on the observed editor, then retry; no text input sent.");
            string mode = GetS(a, "mode", "unicode");
            if (mode == "paste")
            {
                var pasteKeys = Dict("combo", "ctrl+v", "holdMs", 40, "indicatorMs", 800);
                if (GetB(a, "strictHwnd", false)) { pasteKeys["strictHwnd"] = true; pasteKeys["expectHwnd"] = a["expectHwnd"]; }
                bool keep = GetB(a, "restoreClipboard", false);
                string restore = "not-requested";
                if (keep)
                {
                    using (var access = new NativeClipboardAccess())
                    {
                        CheckHumanInput();
                        ClipboardLease lease = ClipboardLease.Begin(access, text);
                        if (lease == null)
                        {
                            // UNPRESERVABLE CLIPBOARD, 2026-11-04: the previous clipboard holds
                            // private/oversized content we cannot snapshot. Overwrite and paste
                            // anyway — a lost opaque clipboard item is recoverable, while the old
                            // refusal fed CJK text to the unicode fallback and an IME-garbled
                            // message actually went out (WeChat, format 49161).
                            MarkMutation();
                            Clipboard.SetDataObject(text, true);
                            Thread.Sleep(60);
                            KeyWithExpectedFocus(pasteKeys, expectedField);
                            Dictionary<string, object> downgraded = Dict("mode", "paste", "chars", text.Length, "focus", focus,
                                "clipboardRestore", "skipped-unpreservable-clipboard");
                            downgraded["clipboardWarning"] = "The previous clipboard could not be preserved (private or oversized formats) and was overwritten by this paste. Restore it manually if it mattered.";
                            if (typeWarn != null) downgraded["warning"] = typeWarn;
                            if (_lastRefocus != null) downgraded["refocused"] = _lastRefocus;
                            return AddFocusReadback(downgraded, a, focus);
                        }
                        Exception inputError = null;
                        try
                        {
                            Thread.Sleep(60);
                            if (!lease.StillOwned())
                                throw NotDispatched("CLIPBOARD_CHANGED", "CLIPBOARD_CHANGED: clipboard changed before paste; no paste keystrokes sent.");
                            KeyWithExpectedFocus(pasteKeys, expectedField);
                        }
                        catch (Exception error) { inputError = error; throw; }
                        finally
                        {
                            // Preserve the original dispatch result even when optional restoration fails.
                            Thread.Sleep(150);
                            try { restore = lease.Restore(); }
                            catch { restore = "restore-failed"; }
                            if (inputError != null) inputError.Data["clipboardRestore"] = restore;
                        }
                    }
                }
                else
                {
                    MarkMutation();
                    Clipboard.SetDataObject(text, true);
                    Thread.Sleep(60);
                    KeyWithExpectedFocus(pasteKeys, expectedField);
                }
                Dictionary<string, object> pr = Dict("mode", "paste", "chars", text.Length, "focus", focus,
                    "clipboardRestore", restore);
                if (restore == "skipped-changed" || restore == "restore-failed")
                    pr["clipboardWarning"] = "Clipboard changed or could not be restored. Verify the target value before repeating input.";
                if (typeWarn != null) pr["warning"] = typeWarn;
                if (_lastRefocus != null) pr["refocused"] = _lastRefocus;
                return AddFocusReadback(pr, a, focus);
            }
            int charDelay = GetI(a, "charDelayMs", 8);
            foreach (char ch in text)
            {
                if (ch == '\r') continue;
                RequireExpectedFocus(expectedField);
                if (ch == '\n') { SendKey(0x0D, false); SendKey(0x0D, true); Thread.Sleep(15); continue; }
                INPUT down = new INPUT();
                down.type = Native.INPUT_KEYBOARD;
                // STAMP OUR OWN INPUT (2026-09-13, caught by a live run): without dwExtraInfo the
                // keyboard hook sees a character with no signature, classifies it as THE HUMAN
                // TYPING, and brakes the session — so the agent's own Unicode typing stopped
                // itself. Any CJK character goes down this path (its VK is VK_PACKET 0xE7), which
                // is what the brake reported verbatim: "human is typing ... (vk 0xE7)". The plain
                // key path has always stamped this (SendKey, line ~3086); this path was missing it.
                down.u.ki.wScan = ch; down.u.ki.dwFlags = Native.KEYEVENTF_UNICODE;
                down.u.ki.dwExtraInfo = Panic.OwnMagic;
                INPUT up = new INPUT();
                up.type = Native.INPUT_KEYBOARD;
                up.u.ki.wScan = ch; up.u.ki.dwFlags = Native.KEYEVENTF_UNICODE | Native.KEYEVENTF_KEYUP;
                up.u.ki.dwExtraInfo = Panic.OwnMagic;
                SendInputChecked(new INPUT[] { down, up });
                Thread.Sleep(charDelay);
            }
            Dictionary<string, object> tr = Dict("mode", "unicode", "chars", text.Length);
            if (typeWarn != null) tr["warning"] = typeWarn;
            if (_lastRefocus != null) tr["refocused"] = _lastRefocus;
            return AddFocusReadback(tr, a, focus);
            }
        }
        static void RequireExpectedFocus(AutomationElement expected)
        {
            if (expected == null) return;
            try {
                var actual = AutomationElement.FocusedElement;
                if (actual != null && Automation.Compare(actual, expected)) return;
            } catch (ElementNotAvailableException) { }
            throw InputInterrupted("INPUT_FIELD_CHANGED", "The expected field no longer has focus; inspect the field before continuing.");
        }

        static Dictionary<string, object> AddFocusReadback(Dictionary<string, object> result, Dictionary<string, object> args, Dictionary<string, object> before)
        {
            var after = FocusReport(args, false);
            result["focusBefore"] = before; result["focusAfter"] = after; result["focus"] = after;
            return result;
        }

        // ---------- clipboard ----------
        static Dictionary<string, object> ClipRead(Dictionary<string, object> a)
        {
            if (Clipboard.ContainsText()) return Dict("kind", "text", "text", Clipboard.GetText(), "truncated", false);
            if (Clipboard.ContainsImage()) return Dict("kind", "image", "note", "image clipboard: use clipReadImage");
            return Dict("kind", "empty");
        }
        static Dictionary<string, object> ClipWrite(Dictionary<string, object> a)
        {
            string text = GetS(a, "text", "");
            // Changing the clipboard IS changing the machine: deep steady blue, like any other
            // actuation — even though no pointer or key is involved.
            AgentActing(a, "clipWrite");
            MarkMutation();
            Clipboard.SetDataObject(text, true);
            return Dict("written", true, "chars", text.Length);
        }

        // ---------- launch: open an app / URL / folder / document in ONE op ----------
        // WHY THIS IS AN OP AND NOT A SIDE-EFFECT IN THE PLUGIN (2026-11-07, measured): the
        // plugin's first version spawned explorer from Node. It worked, but it never touched the
        // worker — so the status halo never lit, the human got no signal that the machine had just
        // been acted on, and audit/rate/cooperation had to be re-implemented by hand. This op puts
        // launch on the SAME funnel as every other actuation.
        //
        // RESOLUTION IS ShellExecute's, not ours: ProcessStartInfo.UseShellExecute resolves App
        // Paths aliases ("calc"), shell: verbs, URLs, folders and document associations exactly
        // like the Run dialog. Measured on this machine: `explorer.exe calc` opens a FILE EXPLORER
        // window (a bare word is a location to explorer), while ShellExecute("calc") starts the
        // Calculator — so the launcher, not a shell wrapper, is the correct resolver.
        //
        // INJECTION: the target crosses as ONE Executable/FileName value. No command line is
        // composed, no shell interpreter is involved, and nothing is appended after the target —
        // the same argv-boundary argument the plugin's validate() documents.
        static Dictionary<string, object> Launch(Dictionary<string, object> a)
        {
            string target = GetS(a, "target", "");
            if (target.Length == 0) throw new Exception("LAUNCH_BAD_TARGET: target is empty");
            // Optional arguments (2026-11-07). A dedicated browser profile is a LAUNCHER argument,
            // not part of the target: without this the only route to `msedge.exe --user-data-dir=…`
            // was Win+R, which the input guard reports as INPUT_TARGET_CHANGED after the chord has
            // already landed and then refuses screenshots of the dialog it just opened.
            string arguments = LaunchArguments(a);
            // Same gate as every other mutation: brake/pause/human-input checks run BEFORE the
            // process is started, and the deep steady blue says "the machine is being acted on".
            AgentActing(a, "launch");
            MarkMutation();
            System.Diagnostics.Process started = null;
            try
            {
                var info = new System.Diagnostics.ProcessStartInfo(target) { UseShellExecute = true };
                if (arguments.Length != 0) info.Arguments = arguments;
                started = System.Diagnostics.Process.Start(info);
            }
            catch (Exception e)
            {
                throw new Exception("LAUNCH_FAILED: " + e.Message);
            }
            // A launch returns in milliseconds; a 5 ms flash is invisible to a human. Hold the lit
            // border for a short, SELF-EXPIRING tail (Glow.Touch) instead of a latch, so this can
            // never claim the machine is still being driven after the action has finished.
            int tailMs = GetI(a, "tailMs", 2500);
            if (tailMs > 0)
            {
                tailMs = Math.Min(10000, tailMs);
                Glow.Enabled = true;
                Glow.Touch(tailMs);
            }
            int pid = 0;
            try { if (started != null) pid = started.Id; } catch { pid = 0; }
            return Dict("launched", true, "target", target, "pid", pid, "glowMs", Math.Max(0, tailMs));
        }

        /// Quote ONE argument the way CommandLineToArgvW parses it back. Quoting happens here,
        /// exactly once: the caller passes an array of values, never a pre-built command line.
        static string QuoteArgument(string s)
        {
            if (s.Length > 0 && s.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return s;
            var sb = new StringBuilder();
            sb.Append('"');
            int backslashes = 0;
            foreach (char c in s)
            {
                if (c == '\\') { backslashes++; continue; }
                if (c == '"') { sb.Append('\\', backslashes * 2 + 1); sb.Append('"'); backslashes = 0; continue; }
                if (backslashes > 0) { sb.Append('\\', backslashes); backslashes = 0; }
                sb.Append(c);
            }
            if (backslashes > 0) sb.Append('\\', backslashes * 2);
            sb.Append('"');
            return sb.ToString();
        }

        /// Validate the optional `args` array and turn it into one Windows command line.
        static string LaunchArguments(Dictionary<string, object> a)
        {
            object raw;
            if (!a.TryGetValue("args", out raw) || raw == null) return "";
            if (raw is string) throw new Exception("LAUNCH_BAD_ARGS: args must be an array of strings, not a string");
            var list = raw as System.Collections.IEnumerable;
            if (list == null) throw new Exception("LAUNCH_BAD_ARGS: args must be an array of strings");
            var parts = new List<string>();
            foreach (object item in list)
            {
                if (item == null) throw new Exception("LAUNCH_BAD_ARGS: null argument");
                string s = Convert.ToString(item);
                if (s.Length == 0) throw new Exception("LAUNCH_BAD_ARGS: empty argument");
                if (s.Length > 2000) throw new Exception("LAUNCH_BAD_ARGS: argument longer than 2000 characters");
                if (s.IndexOf('\0') >= 0) throw new Exception("LAUNCH_BAD_ARGS: NUL in argument");
                parts.Add(QuoteArgument(s));
            }
            if (parts.Count > 64) throw new Exception("LAUNCH_BAD_ARGS: more than 64 arguments");
            return string.Join(" ", parts);
        }

        // ---------- windows ----------
        static Dictionary<string, object> RectDict(RECT r)
        {
            return Dict("x", r.Left, "y", r.Top, "width", r.Right - r.Left, "height", r.Bottom - r.Top);
        }
        static Dictionary<string, object> WinDict(IntPtr h)
        {
            StringBuilder sb = new StringBuilder(512); Native.GetWindowText(h, sb, 512);
            StringBuilder cb = new StringBuilder(256); Native.GetClassName(h, cb, 256);
            RECT r; Native.GetWindowRect(h, out r);
            uint pid; Native.GetWindowThreadProcessId(h, out pid);
            string proc = null;
            try { proc = Process.GetProcessById((int)pid).ProcessName; } catch { }
            return Dict(
                "hwnd", h.ToInt64(), "pid", pid, "process", proc,
                "title", sb.ToString(), "class", cb.ToString(),
                "rect", RectDict(r),
                "active", h == Native.GetForegroundWindow(),
                "minimized", Native.IsIconic(h));
        }

        static Dictionary<string, object> WindowOnDisplay(IntPtr hwnd)
        {
            var window = WinDict(hwnd);
            var screen = Screen.FromHandle(hwnd);
            var work = screen.WorkingArea;
            window["display"] = screen.DeviceName;
            window["workArea"] = Dict("x", work.X, "y", work.Y, "width", work.Width, "height", work.Height);
            return window;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct COMBOBOXINFO
        {
            public int cbSize; public RECT item, button; public uint buttonState;
            public IntPtr combo, edit, list;
        }
        [DllImport("user32.dll")] static extern bool GetComboBoxInfo(IntPtr combo, ref COMBOBOXINFO info);

        static IntPtr FeedbackSurface(IntPtr owner)
        {
            IntPtr foreground = TopLevel(Native.GetForegroundWindow());
            IntPtr active = owner;
            if (IsEnabledOwnedPopup(owner, foreground)) active = foreground;
            else if (!Native.IsWindowEnabled(owner)) {
                var modal = Native.GetLastActivePopup(owner);
                if (IsEnabledOwnedPopup(owner, modal)) active = modal;
            }
            if (active != foreground) return active;
            uint pid; uint tid = Native.GetWindowThreadProcessId(active, out pid);
            var gui = new Native.GUITHREADINFO(); gui.cbSize = Marshal.SizeOf(typeof(Native.GUITHREADINFO));
            if (tid == 0 || !Native.GetGUIThreadInfo(tid, ref gui)) return active;
            if (gui.hwndMenuOwner != IntPtr.Zero && TopLevel(gui.hwndMenuOwner) == active) {
                IntPtr menu = IntPtr.Zero;
                Native.EnumWindows(delegate(IntPtr h, IntPtr unused) {
                    uint process;
                    if (Native.IsWindowVisible(h) && ClassOf(h) == "#32768" && Native.GetWindowThreadProcessId(h, out process) == tid) {
                        menu = h; return false;
                    }
                    return true;
                }, IntPtr.Zero);
                if (menu != IntPtr.Zero) return menu;
            }
            for (IntPtr h = gui.hwndFocus; h != IntPtr.Zero && h != active && TopLevel(h) == active; h = Native.GetParent(h)) {
                var combo = new COMBOBOXINFO(); combo.cbSize = Marshal.SizeOf(typeof(COMBOBOXINFO));
                if (GetComboBoxInfo(h, ref combo) && combo.combo == h && Native.IsWindowVisible(combo.list)) return combo.list;
            }
            return active;
        }

        static Dictionary<string, object> WindowDetails(IntPtr hwnd)
        {
            RECT r;
            if (!Native.IsWindow(hwnd) || !Native.GetWindowRect(hwnd, out r)) throw new Exception("WINDOW_UNAVAILABLE: observe windows again");
            var popups = new List<object>();
            Native.EnumWindows(delegate(IntPtr h, IntPtr unused) {
                if (IsEnabledOwnedPopup(hwnd, h)) popups.Add(WindowOnDisplay(h));
                return true;
            }, IntPtr.Zero);
            var samples = new List<object>();
            if (Native.IsWindowVisible(hwnd) && !Native.IsIconic(hwnd)) {
                foreach (int fx in new int[] { 1, 2, 3 }) foreach (int fy in new int[] { 1, 2, 3 }) {
                    POINT p; p.X = r.Left + (r.Right-r.Left)*fx/4; p.Y = r.Top + (r.Bottom-r.Top)*fy/4;
                    var hit = GetAncestor(Native.WindowFromPoint(p), 2);
                    samples.Add(Dict("x", p.X, "y", p.Y, "receiver", hit.ToInt64(), "target", hit == hwnd));
                }
            }
            return Dict("window", WindowOnDisplay(hwnd), "ownedPopups", popups, "hitSamples", samples);
        }

        static Dictionary<string, object> Windows(Dictionary<string, object> a)
        {
            if (a.ContainsKey("feedbackHwnd")) {
                IntPtr owner = TopLevel(new IntPtr(GetI(a, "feedbackHwnd", 0)));
                if (!Native.IsWindow(owner)) throw new Exception("WINDOW_UNAVAILABLE: feedback target closed");
                IntPtr target = FeedbackSurface(owner);
                return Dict("owner", owner.ToInt64(), "ownerTitle", WinTitleOf(owner), "target", WinDict(target), "popup", target != owner);
            }
            if (a.ContainsKey("inspectHwnd")) return WindowDetails(new IntPtr(GetI(a, "inspectHwnd", 0)));
            if (a.ContainsKey("appQuery")) return FindRegisteredApps(GetS(a, "appQuery", ""));
            uint self = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
            List<object> list = new List<object>();
            Native.EnumWindows(delegate(IntPtr h, IntPtr l)
            {
                if (!Native.IsWindowVisible(h)) return true;
                StringBuilder sb = new StringBuilder(512);
                if (Native.GetWindowText(h, sb, 512) == 0) return true;
                // Hide this worker's own click-through indicator overlay (test report 2026-11-04):
                // it is a full-screen topmost layer, never a target, and listing it only invites
                // the model to "activate" the thing that must never take focus.
                uint pid; Native.GetWindowThreadProcessId(h, out pid);
                if (pid == self) return true;
                list.Add(WinDict(h));
                return true;
            }, IntPtr.Zero);
            return Dict("windows", list, "virtualScreen", VirtualScreenDict(),
                "cooperation", Panic.CooperationState(), "indicator", IndicatorSnapshot());
        }

        [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
        static extern int GetApplicationUserModelId(IntPtr process, ref uint length, StringBuilder id);

        static string ProcessAppId(uint pid)
        {
            IntPtr process = Native.OpenProcess(Native.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (process == IntPtr.Zero) return null;
            try {
                uint length = 512;
                var id = new StringBuilder((int)length);
                return GetApplicationUserModelId(process, ref length, id) == 0 ? id.ToString() : null;
            } catch (EntryPointNotFoundException) { return null; }
            finally { Native.CloseHandle(process); }
        }

        static object ShellRead(object target, string member, params object[] args)
        {
            return target.GetType().InvokeMember(member, System.Reflection.BindingFlags.GetProperty |
                System.Reflection.BindingFlags.InvokeMethod, null, target, args);
        }

        static void ReleaseShell(object obj)
        {
            if (obj != null && Marshal.IsComObject(obj)) Marshal.ReleaseComObject(obj);
        }

        static Dictionary<string, object> FindRegisteredApps(string query)
        {
            query = query.Trim();
            if (query.Length < 1 || query.Length > 120) throw new Exception("appQuery requires 1 to 120 characters");
            var matches = new List<Dictionary<string, object>>();
            object shell = null, folder = null, items = null;
            bool truncated = false;
            try {
                shell = Activator.CreateInstance(System.Type.GetTypeFromProgID("Shell.Application", true));
                folder = ShellRead(shell, "NameSpace", "shell:AppsFolder");
                items = ShellRead(folder, "Items");
                int count = Convert.ToInt32(ShellRead(items, "Count"));
                for (int i = 0; i < count; i++) {
                    object item = ShellRead(items, "Item", i);
                    try {
                        string name = Convert.ToString(ShellRead(item, "Name"));
                        string id = Convert.ToString(ShellRead(item, "Path"));
                        if (name.IndexOf(query, StringComparison.OrdinalIgnoreCase) < 0 && id.IndexOf(query, StringComparison.OrdinalIgnoreCase) < 0) continue;
                        if (matches.Count >= 30) { truncated = true; break; }
                        string target = Convert.ToString(ShellRead(item, "ExtendedProperty", "System.Link.TargetParsingPath"));
                        matches.Add(Dict("name", name, "appId", id, "executable", target, "windows", new List<object>()));
                    } finally { ReleaseShell(item); }
                }
            } finally { ReleaseShell(items); ReleaseShell(folder); ReleaseShell(shell); }
            var identities = new Dictionary<uint, string[]>();
            if (matches.Count > 0) Native.EnumWindows(delegate(IntPtr h, IntPtr unused) {
                if (!Native.IsWindowVisible(h)) return true;
                uint pid = PidOf(h);
                string[] identity;
                if (!identities.TryGetValue(pid, out identity)) {
                    identity = new string[] { ProcessAppId(pid), ProcessImagePath(pid) };
                    identities.Add(pid, identity);
                }
                foreach (var app in matches) {
                    string via = null;
                    if (!String.IsNullOrEmpty(identity[0])) {
                        if (String.Equals(identity[0], (string)app["appId"], StringComparison.OrdinalIgnoreCase)) via = "appId";
                    } else if (!String.IsNullOrEmpty(identity[1]) && String.Equals(identity[1], (string)app["executable"], StringComparison.OrdinalIgnoreCase)) via = "executable";
                    if (via == null) continue;
                    var window = WinDict(h); window["matchBy"] = via;
                    ((List<object>)app["windows"]).Add(window);
                }
                return true;
            }, IntPtr.Zero);
            return Dict("apps", matches, "truncated", truncated, "source", "shell:AppsFolder", "windowScope", "visible top-level windows");
        }

        static string IndicatorStateName(int want)
        {
            switch (want) {
                case 0: return "idle";
                case 1: return "acting";
                case 2: return "capture";
                case 3: return "thinking";
                case 4: return "paused";
                case 5: return "asking";
                case 6: return "human-handoff";
                case 7: return "preparing";
                case 8: return "reserved";
                default: return "unknown";
            }
        }

        static Dictionary<string, object> IndicatorSnapshot()
        {
            // Want/title describe the last rendered frame, not a prediction that
            // an input will run. The cooperation record supplies the handoff cause.
            int want = Glow.Want;
            return Dict("state", IndicatorStateName(want), "want", want,
                "title", Glow.ShownTitle ?? "", "injecting", Glow.Injecting,
                "acting", Glow.Acting, "preparing", Glow.Preparing, "holding", Glow.Holding);
        }

        static IntPtr FindHwnd(Dictionary<string, object> a)
        {
            if (a.ContainsKey("hwnd")) return new IntPtr(GetI(a, "hwnd", 0));
            string title = GetS(a, "titleContains", null);
            string exact = GetS(a, "titleExact", null);
            if (title == null && exact == null) return IntPtr.Zero;

            // Collect EVERY match. A substring match is genuinely ambiguous — "MarkPilot"
            // matches both the editor and a browser tab titled ".../markpilot: ...", and the
            // old code silently activated whichever window EnumWindows reached first. Now an
            // ambiguous selector throws with the candidate list instead of guessing, which is
            // the difference between a wrong window and a fixable error.
            List<IntPtr> hits = new List<IntPtr>();
            List<string> names = new List<string>();
            Native.EnumWindows(delegate(IntPtr h, IntPtr l)
            {
                if (!Native.IsWindowVisible(h)) return true;
                StringBuilder sb = new StringBuilder(512); Native.GetWindowText(h, sb, 512);
                string t = sb.ToString();
                bool match = exact != null
                    ? string.Equals(t, exact, StringComparison.OrdinalIgnoreCase)
                    : t.IndexOf(title, StringComparison.OrdinalIgnoreCase) >= 0;
                if (match) { hits.Add(h); names.Add(t); }
                return true;
            }, IntPtr.Zero);

            if (hits.Count == 0) return IntPtr.Zero;
            if (hits.Count == 1 || GetB(a, "pickFirst", false)) return hits[0];

            StringBuilder msg = new StringBuilder();
            msg.Append("ambiguous window selector: ").Append(hits.Count).Append(" visible windows match ");
            msg.Append(exact != null ? ("titleExact=\"" + exact + "\"") : ("titleContains=\"" + title + "\""));
            msg.Append(". Pass hwnd instead. Candidates:");
            for (int i = 0; i < hits.Count && i < 8; i++)
            {
                uint pid; Native.GetWindowThreadProcessId(hits[i], out pid);
                string proc = "";
                try { proc = Process.GetProcessById((int)pid).ProcessName; } catch { }
                msg.Append(" [").Append(hits[i].ToInt64()).Append("] ").Append(proc).Append(" — ");
                string t = names[i]; if (t.Length > 60) t = t.Substring(0, 60) + "…";
                msg.Append(t).Append(';');
            }
            throw new Exception(msg.ToString());
        }

        static bool IsEnabledOwnedPopup(IntPtr owner, IntPtr popup)
        {
            if (popup == IntPtr.Zero || popup == owner || !Native.IsWindowVisible(popup) || !Native.IsWindowEnabled(popup)) return false;
            IntPtr h = popup;
            for (int depth = 0; depth < 32 && h != IntPtr.Zero; depth++) {
                h = Native.GetWindow(h, 4); // GW_OWNER
                if (h == owner) return true;
            }
            return false;
        }

        static Dictionary<string, object> Activate(Dictionary<string, object> a)
        {
            IntPtr h = FindHwnd(a);
            if (h == IntPtr.Zero) throw new Exception("window not found");
            HostGuard(h, "activate");
            AgentActing(a, "activate");
            // The whole ladder now lives in RefocusWindow (shared with the keyboard focus
            // guard, which must re-assert the same window before typing).
            IntPtr receiver = h;
            if (!Native.IsWindowEnabled(h)) {
                receiver = Native.GetForegroundWindow();
                if (!IsEnabledOwnedPopup(h, receiver)) receiver = Native.GetLastActivePopup(h);
                if (!IsEnabledOwnedPopup(h, receiver)) receiver = Native.GetWindow(h, 6); // GW_ENABLEDPOPUP
                if (!IsEnabledOwnedPopup(h, receiver))
                    return Dict("activated", false, "hwnd", h.ToInt64(), "hint", "Window is disabled. Observe its current dialog before activating.");
                HostGuard(receiver, "activate");
            }
            string how = RefocusWindow(receiver, GetB(a, "clickFallback", true));
            uint confirmedPid = 0;
            long modalOf = 0;
            IntPtr foreground = Native.GetForegroundWindow();
            // A MODAL DIALOG of the same app becomes the real input receiver (Find/Replace, Save As,
            // a print dialog). Confirming the parent instead left every later key and screenshot
            // refused while the app was literally waiting for an answer.
            IntPtr dialog = (foreground != IntPtr.Zero && foreground != h && SameInputFamily(h, foreground)) ? foreground : IntPtr.Zero;
            IntPtr confirmed = dialog != IntPtr.Zero ? dialog : h;
            if (how == null || !Native.IsWindow(h) || (receiver != h && (confirmed != receiver || !IsEnabledOwnedPopup(h, confirmed))) ||
                (confirmedPid = PidOf(confirmed)) == 0 || !IsForeground(confirmed)) how = "failed";
            else
            {
                if (dialog != IntPtr.Zero) modalOf = h.ToInt64();
                SetSticky(confirmed);
                _kickoffFocus.Confirm(confirmed.ToInt64(), confirmedPid);
            }
            CheckHumanInput();
            if (how != "failed") _keyboardReobserveRequired = false;
            return Dict("activated", how != "failed", "activatedVia", how,
                        "hwnd", confirmed.ToInt64(), "pid", confirmedPid == 0 ? null : (object)confirmedPid,
                        "modalOf", modalOf == 0 ? null : (object)modalOf,
                        "hint", how == "failed"
                            ? "foreground lock refused every method; click the window (or its taskbar button) and retry"
                            : null);
        }

        static bool IsForeground(IntPtr h) { return h == Native.GetForegroundWindow(); }

        // ---------- focus discipline: where will the keystrokes land? ----------
        //
        // 2026-09-13: "moving the mouse into the DSH chat box and typing basically never
        // worked". Synthetic KEYBOARD input is not addressed to a window at all — SendInput
        // types into whatever owns the FOREGROUND, so a click that lands perfectly can still be
        // followed by text that goes somewhere else (an approval card, the agent host, a toast)
        // and NOTHING errors. Two hard rules follow, and both live here:
        //   1. before any keyboard op, re-assert the window the agent last worked in and report
        //      which window actually received the keys;
        //   2. if that window belongs to an ELEVATED process while we are not, UIPI silently
        //      drops every event — say so loudly instead of reporting a successful no-op.
        static IntPtr _stickyHwnd = IntPtr.Zero;
        static volatile bool _keyboardReobserveRequired;
        const string KeyboardReobserveHint = "A window-management chord was dispatched; this is not proof that a switch succeeded. " +
            "Inspect computer_state {windows:true}, then use computer_window {hwnd:...,op:'activate'} and require activated:true before further keyboard input.";
        static void InvalidateKeyboardTarget()
        {
            _stickyHwnd = IntPtr.Zero;
            ResetKickoffFocus();
            _keyboardReobserveRequired = true;
        }
        static void CheckKeyboardReobserve()
        {
            if (!_keyboardReobserveRequired) return;
            var error = NotDispatched("INPUT_REOBSERVE_REQUIRED", "INPUT_REOBSERVE_REQUIRED: " + KeyboardReobserveHint);
            error.Data["reobserveRequired"] = true;
            throw error;
        }
        static readonly KickoffFocus _kickoffFocus = new KickoffFocus();
        public static void ResetKickoffFocus() { _kickoffFocus.Reset(); }
        public static long RecoveryTarget(out uint pid)
        {
            IntPtr foreground = Native.GetForegroundWindow();
            Native.GetWindowThreadProcessId(foreground, out pid);
            long target = _kickoffFocus.Target;
            string problem = _kickoffFocus.CaptureProblem(true, false, false,
                Native.IsWindow(new IntPtr(target)), foreground.ToInt64(), pid, false);
            if (problem == null) return target;
            // Same-family foreground (a dialog of this app) is the target now.
            return target != 0 && SameInputFamily(new IntPtr(target), foreground) ? foreground.ToInt64() : 0;
        }
        static void ValidateKickoffCapture(Dictionary<string, object> a)
        {
            if (!GetB(a, "__kickoff", true)) return; // stamped by the core for read-only mode
            if (!Panic.CycleLit || Panic.Stopped || Panic.Exited) return;
            IntPtr target = new IntPtr(_kickoffFocus.Target);
            IntPtr fg = TopLevel(Native.GetForegroundWindow());
            string problem = _kickoffFocus.CaptureProblem(Panic.CycleLit, Panic.Stopped, Panic.Exited,
                target != IntPtr.Zero && Native.IsWindow(target), fg.ToInt64(), PidOf(fg), IsHostWindow(fg) && !HostDrivingAllowed());
            // A dialog of the same app is the target now (its hwnd replaced the one we confirmed):
            // refusing there blocked the very screenshot that shows what the dialog is asking.
            if (problem != null && target != IntPtr.Zero && SameInputFamily(target, fg)) return;
            if (problem != null)
            {
                // NAME THE ACTUAL FOREGROUND (test report 2026-11-04): "identify the intended
                // window" without saying who holds the foreground forced an extra computer_state
                // round trip just to learn the one fact this refusal already measured.
                StringBuilder fgTitle = new StringBuilder(256);
                if (fg != IntPtr.Zero) Native.GetWindowText(fg, fgTitle, fgTitle.Capacity);
                throw new Exception(
                    "KICKOFF-FOCUS-REQUIRED: " + problem + ". No screenshot was returned. " +
                    "Foreground now: hwnd=" + fg.ToInt64() + ", pid=" + PidOf(fg) +
                    ", title=\"" + fgTitle.ToString() + "\". " +
                    "If the reported foreground HWND and PID match the target already verified for this task, reactivate it. " +
                    "Otherwise identify the intended window with computer_state {windows:true}. " +
                    "Use computer_window {hwnd:...,op:'activate'} and require activated:true before retrying the screenshot.");
            }
        }

        static IntPtr TopLevel(IntPtr h)
        {
            if (h == IntPtr.Zero) return IntPtr.Zero;
            IntPtr cur = h, parent;
            int guard = 0;
            while (guard++ < 32 && (parent = Native.GetParent(cur)) != IntPtr.Zero) cur = parent;
            return cur;
        }

        static string WinTitleOf(IntPtr h)
        {
            try { StringBuilder sb = new StringBuilder(512); Native.GetWindowText(h, sb, 512); return sb.ToString(); }
            catch { return ""; }
        }

        static string Short(string s, int n)
        {
            if (s == null) return "";
            s = s.Replace("\r", " ").Replace("\n", " ").Trim();
            return s.Length <= n ? s : s.Substring(0, n) + "…";
        }

        /// Remember "this is the window the agent is working in" — set by activate, by every
        /// click (from the window under the click point) and by uiaAct.
        static void SetSticky(IntPtr h)
        {
            IntPtr t = TopLevel(h);
            // The host is never "the window the agent is working in": 2026-09-12 the sticky
            // target followed the host window and the next click went into it. Click/activate
            // already refuse a host window, so this only removes the retry path.
            if (t != IntPtr.Zero && Native.IsWindow(t) && (!IsHostWindow(t) || HostDrivingAllowed())) _stickyHwnd = t;
        }

        static uint PidOf(IntPtr h) { uint pid = 0; try { Native.GetWindowThreadProcessId(h, out pid); } catch { } return pid; }

        // ---------- host guard: never drive the process that spawned us ----------
        // index.js spawns this worker FROM the DSH host process and hands it two facts about
        // that host: DSH_CU_HOST_PID (the parent's own pid) and DSH_CU_HOST_EXE (its
        // executable). The host is Electron, so the window a human actually interacts with
        // belongs to a DIFFERENT process of the same application (main / renderer / GPU) than
        // the parent pid - matching the IMAGE PATH catches all of them at once, the pid is the
        // narrower second condition. 2026-09-12: the human typed into the DSH chat window, it
        // took the foreground, the sticky target followed it and a click was delivered INTO the
        // host. Driving the host must be impossible, so every op that resolves a VICTIM window
        // (the pixel it would click, the window that owns the foreground, the window it would
        // move/close) asks here first and refuses BEFORE any input is sent. Observation-only
        // ops (capture, uia, probe, windows, focus, ...) never ask, so looking at the host stays
        // allowed. Both variables absent, or a pid <= 0, means the guard is disabled - a one-shot
        // CLI worker started by hand from a shell keeps working exactly as before.
        static int _hostPid = -1;          // -1 = not read yet, 0 = guard disabled
        static string _hostExe = null;     // null = no path condition
        static bool _hostCfgRead = false;

        static void HostGuardInit()
        {
            if (_hostCfgRead) return;
            _hostCfgRead = true;
            try
            {
                string s = Environment.GetEnvironmentVariable("DSH_CU_HOST_PID");
                int p;
                if (!string.IsNullOrEmpty(s) && int.TryParse(s.Trim(), out p) && p > 0) _hostPid = p;
                else _hostPid = 0;
            }
            catch { _hostPid = 0; }
            try
            {
                string e = Environment.GetEnvironmentVariable("DSH_CU_HOST_EXE");
                _hostExe = string.IsNullOrEmpty(e) ? null : e.Trim();
            }
            catch { _hostExe = null; }
        }

        /// Full image path of a process. Deliberately NOT Process.GetProcessById(pid).MainModule:
        /// that throws for every process this worker may not read, which would turn a lookup
        /// failure into a refusal. Here an unreadable process simply does not match.
        static string ProcessImagePath(uint pid)
        {
            IntPtr hp = IntPtr.Zero;
            try
            {
                hp = Native.OpenProcess(Native.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
                if (hp == IntPtr.Zero) return null;
                int cap = 1024;
                StringBuilder sb = new StringBuilder(cap);
                int len = cap;
                if (!Native.QueryFullProcessImageName(hp, 0, sb, ref len)) return null;
                return sb.ToString(0, len);
            }
            catch { return null; }
            finally { try { if (hp != IntPtr.Zero) Native.CloseHandle(hp); } catch { } }
        }

        /// Why the host exemption did or did not match — one sentence, written once per process.
        ///
        /// 2026-09-14: a keystroke aimed at the DSH CHAT was classified as "typing at some other
        /// window" and braked the machine. The window belonged to pid 51912 while the plugin had
        /// armed the guard with pid 51632 — BOTH `...\DSH Desktop.exe`, i.e. exactly the case the
        /// image-path fallback below exists for — so the fallback (or the variable feeding it) is
        /// what failed, and nothing recorded which. The guard now says so the first time it is asked,
        /// and the brake's evidence carries the same fields, so the next incident is a log line.
        static volatile bool _hostDiagLogged = false;

        static string HostGuardDiag(int pid)
        {
            HostGuardInit();
            string fgPath = ProcessImagePath((uint)pid);
            return "askedPid=" + pid +
                "; armedPid=" + _hostPid +
                "; hostExe=" + (_hostExe == null ? "<null>" : _hostExe) +
                "; askedExe=" + (fgPath == null ? "<unreadable>" : fgPath.Trim()) +
                "; match=" + (((_hostPid > 0 && pid == _hostPid) ? "pid" :
                    (fgPath != null && _hostExe != null &&
                     string.Equals(fgPath.Trim(), _hostExe, StringComparison.OrdinalIgnoreCase)) ? "path" : "none"));
        }

        /// Is this pid the host, or one of the host application's other processes?
        /// A failed or unreadable lookup returns false: the guard must fail OPEN, never blocking
        /// legitimate work because a third-party process could not be opened.
        static bool IsHostPid(int pid)
        {
            if (pid <= 0) return false;
            HostGuardInit();
            if (_hostPid <= 0 && _hostExe == null) return false;
            if (_hostPid > 0 && pid == _hostPid) return true;
            if (_hostExe == null) return false;
            string path = ProcessImagePath((uint)pid);
            bool matched = path != null && string.Equals(path.Trim(), _hostExe, StringComparison.OrdinalIgnoreCase);
            // RECORD ONLY THE INTERESTING MISS (defect R3, found by verify2). A once-per-process
            // record was spent by the FIRST ordinary window the guard ever looked at (measured:
            // askedExe=explorer.exe), so the case this diagnostic exists for — the DSH window itself
            // failing to match — was normally never logged, and every session collected one record
            // that meant nothing. The interesting miss is the one whose image is the SAME FILE NAME
            // as the host's but did not match: that is an Electron sibling process (the exact
            // 2026-09-14 incident: window pid 51912 vs armed 51632, both DSH Desktop.exe).
            bool sameImageName = false;
            try
            {
                if (path != null && _hostExe != null)
                    sameImageName = string.Equals(Path.GetFileName(path.Trim()), Path.GetFileName(_hostExe),
                        StringComparison.OrdinalIgnoreCase);
            }
            catch { }
            if (!matched && sameImageName && !_hostDiagLogged)
            {
                _hostDiagLogged = true;   // once per process: enough to diagnose, never a log storm
                Program.AuditRecord("HOSTGUARD-MISS", HostGuardDiag(pid));
            }
            return matched;
        }

        /// The DSH host's own top-level window — what to raise when the agent has a question.
        ///
        /// The host is Electron, so the plugin's pid is NOT the window's pid; the match is by IMAGE
        /// PATH (IsHostPid), the same rule the guard uses. Several windows share that image
        /// (utility/hidden ones), so the largest visible titled one is the app window.
        public static IntPtr HostMainWindow()
        {
            if (!HostConfigured()) return IntPtr.Zero;
            IntPtr best = IntPtr.Zero; long bestArea = 0;                 // a restored app window
            IntPtr bestIconic = IntPtr.Zero; long bestIconicArea = 0;     // MINIMIZED — still the host
            try
            {
                Native.EnumWindows(delegate(IntPtr h, IntPtr l)
                {
                    try
                    {
                        if (!Native.IsWindowVisible(h)) return true;
                        // IDENTITY FIRST, MINIMIZED OR NOT (desktop finding, 2026-09-13). Skipping
                        // iconic windows made a MINIMIZED DSH invisible to the ask op: HostMainWindow()
                        // returned zero, so nothing was raised and the caret was placed nowhere —
                        // measured hostRaised:false/caretPlaced:false with DSH minimized, while the
                        // same call succeeded with DSH on screen. A minimized window is still the host;
                        // restoring it is the CALLER's job (see AskOp), not a reason to hide it.
                        if (!IsHostWindow(h) || (Native.GetWindowLong(h, -20) & 0x80) != 0) return true;
                        StringBuilder sb = new StringBuilder(512);
                        if (Native.GetWindowText(h, sb, 512) == 0) return true;
                        if (sb.ToString() == "DSH Pet") return true; // legacy pet windows without TOOLWINDOW
                        Dictionary<string, object> wd = WinDict(h);
                        Dictionary<string, object> rr = (Dictionary<string, object>)wd["rect"];
                        long area = Convert.ToInt64(rr["width"]) * Convert.ToInt64(rr["height"]);
                        if (Native.IsIconic(h))
                        {
                            if (area > bestIconicArea) { bestIconicArea = area; bestIconic = h; }
                        }
                        else if (area > bestArea) { bestArea = area; best = h; }
                    }
                    catch { }
                    return true;
                }, IntPtr.Zero);
            }
            catch { }
            // A restored window always wins; the minimized one is the fallback, never nothing.
            return best != IntPtr.Zero ? best : bestIconic;
        }

        /// Put the caret in the DSH composer — a UIA SetFocus, NOT input injection.
        ///
        /// HOST-GUARD EXEMPTION, deliberate and narrow: raising the host and focusing its composer
        /// is the POINT of the ask feature ("切出 DSH 窗口来问我，光标直接落在输入栏"). The guard
        /// exists so the agent never drives its own host BY ACCIDENT while chasing a target; this is
        /// not that. NOTHING here clicks and NOTHING here types: one SetForegroundWindow and one
        /// SetFocus. If it fails it returns false and the human clicks the box themselves.
        /// Diagnostics from the last FocusHostComposer() call. Returned to the agent by the ask op
        /// so a failure carries NUMBERS ("4 Edits, 0 big enough, tree still lazy") instead of a
        /// shrug — the rule that every failed guard must say why it failed.
        public static volatile string CaretDiag = "";

        public static bool FocusHostComposer(IntPtr host)
        {
            try
            {
                // 1. The ROOT itself can be late: FromHandle on a window that has just been raised
                //    sometimes yields nothing at all. Retry before believing it.
                AutomationElement root = null;
                for (int i = 0; i < 10 && root == null; i++)
                {
                    try { root = AutomationElement.FromHandle(host); } catch { }
                    if (root == null) Thread.Sleep(150);
                }
                if (root == null) { CaretDiag = "FromHandle(host) returned null after 10 tries"; return false; }

                double top = 0, bottom = 0;
                try { System.Windows.Rect hr = root.Current.BoundingRectangle; top = hr.Top; bottom = hr.Bottom; } catch { }

                int lastEdit = 0, lastDoc = 0, lastBig = 0;
                for (int attempt = 0; attempt < 8; attempt++)
                {
                    AutomationElement best = null; double bestArea = 0;
                    int edits = 0, docs = 0, big = 0;
                    foreach (ControlType ct in new ControlType[] { ControlType.Edit, ControlType.Document })
                    {
                        AutomationElementCollection found = null;
                        try
                        {
                            found = root.FindAll(TreeScope.Descendants,
                                new PropertyCondition(AutomationElement.ControlTypeProperty, ct));
                        }
                        catch { }
                        if (found == null) continue;
                        foreach (AutomationElement el in found)
                        {
                            if (ct == ControlType.Edit) edits++; else docs++;
                            try
                            {
                                System.Windows.Rect r = el.Current.BoundingRectangle;
                                if (r.IsEmpty) continue;
                                if (r.Width < 300 || r.Height < 24) continue;               // the composer is BIG
                                if (bottom > top && r.Top < top + (bottom - top) * 0.5) continue;  // bottom half only
                                if (!el.Current.IsEnabled) continue;
                                big++;
                                double area = r.Width * r.Height;
                                if (area > bestArea) { bestArea = area; best = el; }
                            }
                            catch { }
                        }
                    }
                    lastEdit = edits; lastDoc = docs; lastBig = big;
                    if (best != null)
                    {
                        // The window must be foreground for SetFocus to take; it was just raised, but
                        // a slow Electron main thread can steal it back, so re-assert and retry.
                        for (int f = 0; f < 5; f++)
                        {
                            try { best.SetFocus(); } catch { }
                            Thread.Sleep(120);
                            bool mine = false;
                            try
                            {
                                AutomationElement focus = AutomationElement.FocusedElement;
                                mine = focus != null && (focus.Equals(best) ||
                                       (best.Current.AutomationId != null &&
                                        best.Current.AutomationId.Length > 0 &&
                                        best.Current.AutomationId == focus.Current.AutomationId));
                            }
                            catch { }
                            if (mine)
                            {
                                CaretDiag = "focused on attempt " + (attempt + 1) + " (edits " + edits +
                                            ", docs " + docs + ", big " + big + ")";
                                return true;
                            }
                        }
                        CaretDiag = "candidate found (edits " + edits + ", docs " + docs + ", big " + big +
                                    ") but SetFocus never took";
                        return false;
                    }
                    // LAZY TREE: nothing matched yet. Give the content process a moment and look again.
                    Thread.Sleep(180);
                }
                CaretDiag = "no candidate after 8 tries (edits " + lastEdit + ", docs " + lastDoc +
                            ", big enough " + lastBig + ") — the tree may still be lazy, or the composer " +
                            "is not Edit/Document";
                return false;
            }
            catch (Exception e) { CaretDiag = "exception: " + e.Message; return false; }
        }

        public static bool IsHostWindow(IntPtr h)   // Panic's human monitor asks this too
        {
            if (h == IntPtr.Zero) return false;
            return IsHostPid(unchecked((int)PidOf(h)));
        }

        /// True when `child` is `ancestor` itself or a descendant process of it (bounded walk).
        /// This is the ONLY relationship that makes a covered click legitimate: the target app's
        /// own embedded renderer (e.g. WeChatAppEx under Weixin.exe). An unrelated window that
        /// happens to be on top must never receive the input.
        public static bool ProcessDescendsFrom(int child, int ancestor, bool directOnly = false)
        {
            if (child <= 0 || ancestor <= 0) return false;
            if (child == ancestor) return true;
            IntPtr snapshot = Native.CreateToolhelp32Snapshot(Native.TH32CS_SNAPPROCESS, 0);
            if (snapshot == IntPtr.Zero || snapshot == new IntPtr(-1)) return false;
            try
            {
                uint size = (uint)Marshal.SizeOf(typeof(Native.PROCESSENTRY32W));
                int pid = child;
                for (int hop = 0; hop < 16 && pid > 0; hop++)
                {
                    var entry = new Native.PROCESSENTRY32W();
                    entry.dwSize = size;
                    if (!Native.Process32FirstW(snapshot, ref entry)) return false;
                    int parent = 0;
                    do
                    {
                        if (unchecked((int)entry.th32ProcessID) == pid) { parent = unchecked((int)entry.th32ParentProcessID); break; }
                    } while (Native.Process32NextW(snapshot, ref entry));
                    if (parent <= 0) return false;
                    if (parent == ancestor) return true;
                    if (directOnly) return false;
                    pid = parent;
                }
                return false;
            }
            finally { try { Native.CloseHandle(snapshot); } catch { } }
        }

        /// Did the host identity reach us from the launcher? The keyboard half of the human-presence
        /// monitor is gated on it (see Panic.MonitorHuman / HookCallback): without it we cannot
        /// exempt "the human is talking to the agent in the chat", and braking on every chat message
        /// would be far worse than not monitoring the keyboard at all. The MOUSE half needs no host
        /// identity — a hand on the mouse always yields — so it works immediately, config or not.
        public static bool HostConfigured()
        {
            HostGuardInit();
            return _hostPid > 0 || _hostExe != null;
        }

        static string HostGuardMsg(string op, int pid)
        {
            return "HOST-GUARDED: " + op + " would be delivered to the DSH host window (pid " + pid + "). " +
                   "The agent must never drive its own host — activate the intended application first.";
        }

        // ---- host-driving debug gates (lib/host-debug.js) ----
        // Driving the agent's OWN Harness window is refused by default: the host holds the human's
        // approval cards, the question card and the Stop control, so an agent that could click it
        // could approve itself. Self-iteration (debugging another plugin in this same instance)
        // needs it, so there are exactly two gates, both fail-closed, both set OUTSIDE a tool call:
        //   1. the CALLING conversation is danger-full-access (the human's composer setting);
        //   2. debug mode was switched on by hand in Settings -> 电脑操控（调试）.
        // A tool cannot write either: gate 1 lives in the session policy, gate 2 in a host-side file
        // that only the settings page writes.
        static bool _requestHostDebug, _requestHostFull;
        static string _hostDebugFile; static bool _hostDebugFileInit, _hostDebugValue; static int _hostDebugAt;

        /// Hot read of the settings switch (500 ms cache), so toggling it needs no restart.
        static bool HostDebugFileEnabled()
        {
            if (!_hostDebugFileInit)
            {
                _hostDebugFileInit = true;
                try { string p = Environment.GetEnvironmentVariable("DSH_CU_HOST_DEBUG_FILE"); _hostDebugFile = string.IsNullOrEmpty(p) ? null : p; }
                catch { _hostDebugFile = null; }
            }
            if (_hostDebugFile == null) return false;
            int now = unchecked(Environment.TickCount);
            if (_hostDebugAt != 0 && unchecked(now - _hostDebugAt) < 500) return _hostDebugValue;
            _hostDebugAt = now;
            try
            {
                string text = System.IO.File.ReadAllText(_hostDebugFile).Replace(" ", "");
                _hostDebugValue = text.IndexOf("\"enabled\":true", StringComparison.Ordinal) >= 0;
            }
            catch { _hostDebugValue = false; }
            return _hostDebugValue;
        }

        /// True when the core configured host identity at all (production always does).
        static bool HostGuardConfigured() { HostGuardInit(); return _hostPid > 0 || _hostExe != null; }

        /// Last-resort protection for workers launched WITHOUT host identity (CLI/MCP/test
        /// harnesses): the 2026-11-08 accident sent WM_CLOSE to the real Harness from exactly such
        /// a harness. Such a worker must never close/minimize/hide the DSH window unless the caller
        /// explicitly passes confirmHost:true.
        static bool LooksLikeHarness(IntPtr h)
        {
            try
            {
                if (h == IntPtr.Zero) return false;
                string p = ProcessImagePath(PidOf(h));
                if (p == null) return false;
                return string.Equals(System.IO.Path.GetFileName(p.Trim()), "DeepSeek Harness.exe", StringComparison.OrdinalIgnoreCase);
            }
            catch { return false; }
        }

        /// BOTH gates required. Unknown state fails closed.
        static bool HostDrivingAllowed() { return _requestHostDebug && _requestHostFull && HostDebugFileEnabled(); }

        static void GuardHostDriving(int pid, string op)
        {
            if (op == "close" || op == "minimize" || op == "hide")
                throw new Exception("HOST_DEBUG_GATE: " + op + " on the agent's own Harness window is never allowed, not even in debug mode. Nothing was dispatched.");
            if (HostDrivingAllowed())
            {
                try { AuditRecord("HOST-CONTROL", op + "; pid=" + pid + "; debug=1; full=1"); } catch { }
                return;
            }
            throw new Exception("HOST_DEBUG_GATE: " + op + " targets the agent's own Harness window (pid " + pid + "). " +
                "To iterate on plugins in this same instance, open Settings -> 电脑操控（调试）, switch debug mode ON, and make sure THIS conversation is 完全权限 (danger-full-access). " +
                "Nothing was dispatched. Ordinary work should target the application window instead.");
        }

        /// The refusal itself. It throws, exactly like the click precondition below, so Main
        /// answers through the existing error helper Err(...) -> {"ok":false,"error":"HOST_DEBUG_GATE: ..."}
        static void HostGuard(IntPtr window, string op)
        {
            if (!IsHostWindow(window)) return;
            GuardHostDriving(unchecked((int)PidOf(window)), op);
        }

        static void HostGuardPid(int pid, string op)
        {
            if (!IsHostPid(pid)) return;
            GuardHostDriving(pid, op);
        }

        /// For ops whose victim is the window under a POINT: the pixel decides, exactly as the
        /// click path asks WindowFromPoint.
        static void HostGuardPoint(int x, int y, string op)
        {
            POINT p; p.X = x; p.Y = y;
            IntPtr h = IntPtr.Zero;
            try { h = TopLevel(Native.WindowFromPoint(p)); } catch { }
            HostGuard(h, op);
        }

        /// Same, for ops whose target point defaults to wherever the pointer already is.
        static void HostGuardCursor(string op)
        {
            POINT p; Native.GetCursorPos(out p);
            HostGuardPoint(p.X, p.Y, op);
        }

        /// For ops whose victim is whatever owns the FOREGROUND: that is where a synthetic
        /// keystroke actually lands (SendInput is not addressed to a window).
        static void HostGuardForeground(string op)
        {
            IntPtr h = IntPtr.Zero;
            try { h = TopLevel(Native.GetForegroundWindow()); } catch { }
            HostGuard(h, op);
        }

        /// For the window a caller NAMED (expectHwnd / hwnd) or left sticky - the same resolution
        /// FocusReport does, asked BEFORE FocusReport re-asserts it: re-asserting means
        /// SetForegroundWindow, an ALT tap and a titlebar click, so that window must be refused
        /// first or the refusal would arrive after the worker had already driven it.
        static void HostGuardNamed(Dictionary<string, object> a, string op)
        {
            IntPtr want = IntPtr.Zero;
            if (a != null && a.ContainsKey("expectHwnd")) want = new IntPtr(GetI(a, "expectHwnd", 0));
            else if (a != null && a.ContainsKey("hwnd")) want = new IntPtr(GetI(a, "hwnd", 0));
            if (want == IntPtr.Zero) want = _stickyHwnd;
            HostGuard(want, op);
        }

        static string ClassOf(IntPtr h)
        {
            try { StringBuilder cb = new StringBuilder(256); Native.GetClassName(h, cb, 256); return cb.ToString(); }
            catch { return ""; }
        }

        /// Parked off-screen: minimized windows live at -32000, and windows on another virtual
        /// desktop are moved out of reach. Both look "visible" to IsWindowVisible.
        static bool IsOffScreen(IntPtr h)
        {
            try
            {
                RECT r; Native.GetWindowRect(h, out r);
                if (r.Right <= 0 || r.Bottom <= 0 || r.Left >= 32000 || r.Top >= 32000) return true;
                if (Native.IsIconic(h) && r.Left <= -30000) return true;
            }
            catch { }
            return false;
        }

        // ---------- ground truth: what will actually RECEIVE this input? ----------
        //
        // The OS decides where input lands by rules the worker can ASK about instead of guessing:
        //   * a click goes to whatever owns the PIXEL — WindowFromPoint already accounts for
        //     z-order, WS_EX_TRANSPARENT click-through and disabled windows;
        //   * a keystroke goes to whatever owns the FOCUS;
        //   * and in both cases the integrity level (UIPI) can discard the event with NO error.
        //
        // One probe answers all of it. This is deliberately NOT a list of special cases — covered,
        // click-through, off-screen, minimized, stale rect, disabled, hung, elevated, on another
        // desktop — those are simply the FIELDS the report exposes. So a mismatch is always a
        // NAMED mismatch (with the window, pid and reason) instead of a mystery. That is the
        // general capability: 2026-09-13 the human hid the target window behind another one and
        // every click landed on the cover while every tool call reported success.
        static Dictionary<string, object> WinBrief(IntPtr h)
        {
            if (h == IntPtr.Zero || !Native.IsWindow(h)) return null;
            RECT r; Native.GetWindowRect(h, out r);
            uint pid = PidOf(h);
            string proc = null;
            try { proc = Process.GetProcessById((int)pid).ProcessName; } catch { }
            int ex = 0;
            try { ex = Native.GetWindowLong(h, -20); } catch { }
            bool icon = false, vis = false, en = false, hung = false;
            try { icon = Native.IsIconic(h); } catch { }
            try { vis = Native.IsWindowVisible(h); } catch { }
            try { en = Native.IsWindowEnabled(h); } catch { }
            try { hung = Native.IsHungAppWindow(h); } catch { }
            bool off = (r.Right <= 0 || r.Bottom <= 0 || r.Left >= 32000 || r.Top >= 32000 || (icon && r.Left <= -30000));
            Dictionary<string, object> d = Dict(
                "hwnd", h.ToInt64(), "pid", pid, "process", proc,
                "class", ClassOf(h), "title", Short(WinTitleOf(h), 60),
                "rect", RectDict(r),
                "visible", vis, "enabled", en, "minimized", icon, "offScreen", off, "hung", hung,
                // WS_EX_TRANSPARENT = the window is CLICK-THROUGH: the input goes to what is below
                "clickThrough", (ex & 0x20) != 0,
                "layered", (ex & 0x80000) != 0,
                "topmost", (ex & 0x8) != 0);
            if (pid != 0 && ProcessElevated(pid) && !SelfElevated()) d["elevated"] = true;
            try { d["dpi"] = Native.GetDpiForWindow(h); } catch { }
            return d;
        }

        static List<object> AncestorsOf(AutomationElement e, int hops)
        {
            List<object> anc = new List<object>();
            try
            {
                TreeWalker walker = TreeWalker.ControlViewWalker;
                AutomationElement cur = walker.GetParent(e);
                int n = 0;
                while (cur != null && !AutomationElement.Equals(cur, AutomationElement.RootElement) && n < hops)
                {
                    anc.Add(ElemDict(cur));
                    cur = walker.GetParent(cur);
                    n++;
                }
            }
            catch { }
            return anc;
        }

        /// "Who owns this pixel, and what would a click there actually do?" — text only.
        static Dictionary<string, object> ProbePoint(int x, int y)
        {
            POINT p; p.X = x; p.Y = y;
            IntPtr leaf = IntPtr.Zero, root = IntPtr.Zero;
            try { leaf = Native.WindowFromPoint(p); } catch { }
            try { root = TopLevel(leaf); } catch { }

            List<object> chain = new List<object>();
            IntPtr cur = leaf;
            int guard = 0;
            while (cur != IntPtr.Zero && guard++ < 12)
            {
                Dictionary<string, object> b = WinBrief(cur);
                if (b != null) chain.Add(b);
                IntPtr parent = Native.GetParent(cur);
                if (parent == IntPtr.Zero) break;
                cur = parent;
            }

            Dictionary<string, object> d = Dict("point", Dict("x", x, "y", y));
            object leafB = leaf == IntPtr.Zero ? null : (object)WinBrief(leaf);
            d["receives"] = leafB;                     // the window a click would be delivered to
            d["root"] = root == IntPtr.Zero ? null : (object)WinBrief(root);
            d["chain"] = chain;                        // leaf -> ... -> root
            // the APPLICATION-level answer (may be a descendant of `receives`)
            try
            {
                AutomationElement e = AutomationElement.FromPoint(new System.Windows.Point(x, y));
                if (e != null)
                {
                    Dictionary<string, object> ed = ElemDict(e);
                    ed["ancestors"] = AncestorsOf(e, 4);
                    d["element"] = ed;
                }
            }
            catch { }
            // focus context: a keystroke never goes to the pixel, it goes to the focus
            try
            {
                AutomationElement f = AutomationElement.FocusedElement;
                if (f != null)
                {
                    Dictionary<string, object> fd = ElemDict(f);
                    fd["editable"] = Editable(f);
                    d["focused"] = fd;
                    d["typingWouldReach"] = SameProcess(f, root);
                }
            }
            catch { }
            return d;
        }

        /// "Who would receive a keystroke right now, and can it even hold text?" — text only.
        static Dictionary<string, object> ProbeFocus()
        {
            IntPtr fg = Native.GetForegroundWindow();
            IntPtr root = TopLevel(fg);
            Dictionary<string, object> d = Dict("foreground", root == IntPtr.Zero ? null : (object)WinBrief(root));
            try
            {
                AutomationElement f = AutomationElement.FocusedElement;
                if (f != null)
                {
                    Dictionary<string, object> fd = ElemDict(f);
                    fd["editable"] = Editable(f);
                    fd["ancestors"] = AncestorsOf(f, 4);
                    d["focused"] = fd;
                    d["sameProcessAsForeground"] = SameProcess(f, root);
                }
                else d["focused"] = null;
            }
            catch (Exception ex) { d["focusedError"] = ex.Message; }
            return d;
        }

        static bool Editable(AutomationElement e)
        {
            try
            {
                foreach (AutomationPattern ap in e.GetSupportedPatterns())
                    if (ap == ValuePattern.Pattern || ap == TextPattern.Pattern) return true;
            }
            catch { }
            return false;
        }

        /// Does this element live inside that window's process? (menus/popups share the process)
        static bool SameProcess(AutomationElement e, IntPtr root)
        {
            try
            {
                int pid = e.Current.ProcessId;
                return pid != 0 && pid == (int)PidOf(root);
            }
            catch { return false; }
        }

        static int ProcessIntegrityLevel(uint pid)
        {
            if (pid == 0) return -1;
            IntPtr proc = IntPtr.Zero, token = IntPtr.Zero, buffer = IntPtr.Zero;
            try {
                proc = Native.OpenProcess(Native.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
                if (proc == IntPtr.Zero || !Native.OpenProcessToken(proc, Native.TOKEN_QUERY, out token)) return -1;
                uint needed;
                Native.GetTokenInformationBuffer(token, 25, IntPtr.Zero, 0, out needed); // TokenIntegrityLevel
                if (needed < IntPtr.Size || needed > 4096) return -1;
                buffer = Marshal.AllocHGlobal((int)needed);
                if (!Native.GetTokenInformationBuffer(token, 25, buffer, needed, out needed)) return -1;
                IntPtr sid = Marshal.ReadIntPtr(buffer);
                if (sid == IntPtr.Zero) return -1;
                IntPtr countPointer = Native.GetSidSubAuthorityCount(sid);
                if (countPointer == IntPtr.Zero) return -1;
                byte count = Marshal.ReadByte(countPointer);
                if (count == 0 || count > 15) return -1;
                IntPtr rid = Native.GetSidSubAuthority(sid, (uint)(count - 1));
                return rid == IntPtr.Zero ? -1 : Marshal.ReadInt32(rid);
            } catch { return -1; }
            finally {
                if (buffer != IntPtr.Zero) Marshal.FreeHGlobal(buffer);
                if (token != IntPtr.Zero) Native.CloseHandle(token);
                if (proc != IntPtr.Zero) Native.CloseHandle(proc);
            }
        }
        static bool AsyncKeyIntegrityAllows(int self, int foreground)
        { return self >= 0 && foreground >= 0 && foreground <= self; }
        internal static bool CanObserveAsyncKeys(out IntPtr foreground)
        {
            foreground = Native.GetForegroundWindow();
            if (foreground == IntPtr.Zero) return false;
            uint pid = PidOf(foreground);
            // Unknown is NOT unelevated. GetAsyncKeyState reports zero for UIPI
            // failures too, so only known same/lower integrity is usable evidence.
            return AsyncKeyIntegrityAllows(ProcessIntegrityLevel((uint)Process.GetCurrentProcess().Id), ProcessIntegrityLevel(pid)) &&
                Native.GetForegroundWindow() == foreground && PidOf(foreground) == pid;
        }
        static bool ProcessElevated(uint pid)
        {
            if (pid == 0) return false;
            IntPtr proc = IntPtr.Zero, tok = IntPtr.Zero;
            try
            {
                proc = Native.OpenProcess(Native.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
                if (proc == IntPtr.Zero) return false;
                if (!Native.OpenProcessToken(proc, Native.TOKEN_QUERY, out tok)) return false;
                uint info, ret;
                if (!Native.GetTokenInformation(tok, Native.TokenElevation, out info, 4, out ret)) return false;
                return info != 0;
            }
            catch { return false; }
            finally
            {
                if (tok != IntPtr.Zero) { try { Native.CloseHandle(tok); } catch { } }
                if (proc != IntPtr.Zero) { try { Native.CloseHandle(proc); } catch { } }
            }
        }

        static bool _selfElevated = false, _selfElevatedKnown = false;
        static bool SelfElevated()
        {
            if (!_selfElevatedKnown)
            {
                try { _selfElevated = ProcessElevated((uint)Process.GetCurrentProcess().Id); } catch { }
                _selfElevatedKnown = true;
            }
            return _selfElevated;
        }

        /// The activation ladder, shared by `activate` and the focus guard.
        /// Returns the method that worked, or null.
        static string RefocusWindow(IntPtr h, bool clickFallback)
        {
            if (h == IntPtr.Zero || !Native.IsWindow(h)) return null;
            bool wasTopmost = (Native.GetWindowLong(h, -20) & 8) != 0;
            try { return RefocusWindowCore(h, clickFallback, wasTopmost); }
            finally
            {
                // Activation must not demote an existing floating pet, even if
                // an earlier foreground method returned or threw before fallback.
                if (wasTopmost && Native.IsWindow(h) && (Native.GetWindowLong(h, -20) & 8) == 0)
                    Native.SetWindowPos(h, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010 | 0x0200);
            }
        }

        static string RefocusWindowCore(IntPtr h, bool clickFallback, bool wasTopmost)
        {
            CheckHumanInput();
            if (h == IntPtr.Zero || !Native.IsWindow(h)) return null;
            if (!Native.IsWindowVisible(h)) { MarkMutation(); Native.ShowWindow(h, Native.SW_SHOWNOACTIVATE); }
            if (Native.IsIconic(h)) { MarkMutation(); Native.ShowWindow(h, Native.SW_RESTORE); }
            Thread.Sleep(40);
            CheckHumanInput();
            if (IsForeground(h)) return "already-foreground";

            // 1. Become the owner of the LAST INPUT event. Windows releases the foreground lock for
            //    that process, which is THE documented reason SetForegroundWindow silently fails
            //    while another app is in front. (2026-09-13: the agent host re-took the foreground
            //    after every rendered image, and neither SetForegroundWindow, SwitchToThisWindow
            //    nor a title-bar click could win the target window back — the agent simply could
            //    not reach the window it was told to work in.)
            try { SendKey(Native.VK_MENU, false); Thread.Sleep(30); SendKey(Native.VK_MENU, true); Thread.Sleep(30); } catch { }

            CheckHumanInput();

            IntPtr fg = Native.GetForegroundWindow();
            uint fgPid;
            uint fgThread = Native.GetWindowThreadProcessId(fg, out fgPid);
            uint myThread = Native.GetCurrentThreadId();
            bool attached = false;
            try
            {
                if (fgThread != myThread) attached = Native.AttachThreadInput(fgThread, myThread, true);
                CheckHumanInput();
                Native.SetForegroundWindow(h);
            }
            finally { if (attached) Native.AttachThreadInput(fgThread, myThread, false); }
            Thread.Sleep(80);
            if (IsForeground(h)) return "SetForegroundWindow(last-input)";

            CheckHumanInput();
            Native.SwitchToThisWindow(h, true);
            Thread.Sleep(80);
            if (IsForeground(h)) return "SwitchToThisWindow";

            // 2. Temporarily promote normal windows, preserving pre-existing
            //    topmost windows (pets/tool overlays) on success and failure.
            try
            {
                try
                {
                    CheckHumanInput();
                    Native.SetWindowPos(h, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040);
                    Thread.Sleep(70);
                    CheckHumanInput();
                    Native.SetForegroundWindow(h);
                    Thread.Sleep(70);
                }
                finally
                {
                    if (Native.IsWindow(h)) Native.SetWindowPos(h, new IntPtr(wasTopmost ? -1 : -2), 0, 0, 0, 0,
                        0x0001 | 0x0002 | 0x0010 | 0x0200); // restore without focus or owner-z changes
                }
                Thread.Sleep(60);
            }
            catch { }
            CheckHumanInput();
            if (IsForeground(h)) return "topmost-toggle";

            if (!clickFallback) return null;
            // 3. Last resort: a REAL click on the title bar — but ONLY when that pixel is actually
            //    ours. If the window is covered there, clicking would hand the foreground to the
            //    covering window instead of to the target (exactly backwards).
            RECT r; Native.GetWindowRect(h, out r);
            int cx = r.Left + Math.Max(40, (r.Right - r.Left) / 4);
            int cy = r.Top + Math.Max(8, Math.Min(14, (r.Bottom - r.Top) / 20));
            POINT cp; cp.X = cx; cp.Y = cy;
            IntPtr owner = IntPtr.Zero;
            try { owner = TopLevel(Native.WindowFromPoint(cp)); } catch { }
            if (owner != h) return null;
            AnimatedMove(cx, cy, 180);
            Thread.Sleep(50);
            SendMouse(Native.MOUSEEVENTF_LEFTDOWN, 0, 0, 0);
            Thread.Sleep(30);
            SendMouse(Native.MOUSEEVENTF_LEFTUP, 0, 0, 0);
            Thread.Sleep(140);
            if (IsForeground(h)) return "titlebar-click";
            return null;
        }

        /// Focus contract for every keyboard op. Returns a report the model can READ (no
        /// screenshot needed): which window owns the foreground, whether it matched the
        /// intended target, whether it had to be re-asserted, and whether the target is out of
        /// reach because of integrity levels.
        static Dictionary<string, object> FocusReport(Dictionary<string, object> a, bool refocus)
        {
            if (refocus) CheckKeyboardReobserve(); // explicit old expectHwnd is not fresh authorization
            IntPtr want = IntPtr.Zero;
            if (a != null && a.ContainsKey("expectHwnd")) want = new IntPtr(GetI(a, "expectHwnd", 0));
            else if (a != null && a.ContainsKey("hwnd")) want = new IntPtr(GetI(a, "hwnd", 0));
            if (want == IntPtr.Zero) want = _stickyHwnd;
            if (refocus)
            {
                string missing = KickoffFocus.InputProblem(want.ToInt64(),
                    want != IntPtr.Zero && Native.IsWindow(want), want.ToInt64());
                if (missing != null) throw new Exception("INPUT-TARGET-REFUSED: " + missing + ". The requested input was not sent.");
            }

            string repaired = null;
            IntPtr fg = Native.GetForegroundWindow();
            bool exact = GetB(a, "strictHwnd", false) || GetS(a, "shotGeometry", null) != null;
            if (refocus && exact && (!Native.IsWindowEnabled(want) || want != GetAncestor(fg, 2)))
                throw InputInterrupted("INPUT_TARGET_CHANGED", "The explicitly named window is no longer foreground. Observe the receiver again.");
            if (refocus && !exact && want != IntPtr.Zero && TopLevel(fg) != want)
            {
                repaired = RefocusWindow(want, true);
                Thread.Sleep(50);
                fg = Native.GetForegroundWindow();
            }
            IntPtr root = exact ? GetAncestor(fg, 2) : TopLevel(fg);
            if (refocus)
            {
                string mismatch = KickoffFocus.InputProblem(want.ToInt64(),
                    want != IntPtr.Zero && Native.IsWindow(want), root.ToInt64());
                if (mismatch != null) throw new Exception("INPUT-TARGET-REFUSED: " + mismatch + ". The requested input was not sent.");
            }
            uint pid = PidOf(root);
            Dictionary<string, object> rep = Dict(
                "hwnd", root.ToInt64(),
                "title", WinTitleOf(root),
                "pid", pid,
                "expected", want == IntPtr.Zero ? null : (object)want.ToInt64(),
                "match", want == IntPtr.Zero ? null : (object)(root == want),
                "refocused", repaired);
            if (ProcessElevated(pid) && !SelfElevated())
                rep["warning"] = "ELEVATED TARGET: the foreground window belongs to an elevated process (pid " + pid +
                    ") while this worker is not elevated — Windows (UIPI) silently discards synthetic input to it. " +
                    "Nothing was typed/clicked as far as the target is concerned. Fix: run that app and DSH at the same elevation.";
            return rep;
        }



        // ---------- focus: put the keyboard somewhere, and PROVE it before typing ----------
        // Typing follows the focused CONTROL, not the foreground window: activating Word's Find
        // dialog and typing still landed in the document (measured 2026-11-07 — "abc" was inserted
        // into the .doc while the field stayed empty). This op clicks the field, reports where focus
        // actually went (UIA focused element), and whether a caret is provable there, so a caller
        // can refuse to type into an unproven field instead of discovering it in the file.
        static Dictionary<string, object> FocusedElementReport()
        {
            try
            {
                AutomationElement fe = AutomationElement.FocusedElement;
                if (fe == null) return Dict("available", false);
                string type = null, name = null, id = null;
                try { type = fe.Current.ControlType.ProgrammaticName; } catch { }
                try { name = fe.Current.Name; } catch { }
                try { id = fe.Current.AutomationId; } catch { }
                return Dict("available", true, "controlType", type, "name", Short(name, 48), "automationId", id);
            }
            catch (Exception e) { return Dict("available", false, "error", e.GetType().Name); }
        }

        static Dictionary<string, object> CaretReport()
        {
            try
            {
                Native.GUITHREADINFO info = new Native.GUITHREADINFO();
                info.cbSize = Marshal.SizeOf(typeof(Native.GUITHREADINFO));
                IntPtr fg = Native.GetForegroundWindow();
                uint pid;
                uint thread = Native.GetWindowThreadProcessId(fg, out pid);
                if (thread == 0 || !Native.GetGUIThreadInfo(thread, ref info) || info.hwndCaret == IntPtr.Zero)
                    return Dict("available", false);
                POINT p = new POINT();
                p.X = info.rcCaret.Left; p.Y = info.rcCaret.Top;
                Native.ClientToScreen(info.hwndCaret, ref p);
                return Dict("available", true, "x", p.X, "y", p.Y,
                            "height", Math.Max(1, info.rcCaret.Bottom - info.rcCaret.Top));
            }
            catch (Exception e) { return Dict("available", false, "error", e.GetType().Name); }
        }

        static Dictionary<string, object> FocusField(Dictionary<string, object> a)
        {
            int x = GetI(a, "x", int.MinValue), y = GetI(a, "y", int.MinValue);
            if (x == int.MinValue || y == int.MinValue)
                throw new Exception("FOCUS_POINT_REQUIRED: focus needs the field's x,y in screen pixels; nothing was clicked");
            IntPtr want = a.ContainsKey("hwnd") && GetI(a, "hwnd", 0) != 0 ? new IntPtr(GetI(a, "hwnd", 0)) : IntPtr.Zero;
            AgentActing(a, "focusField");
            MarkMutation();
            if (want != IntPtr.Zero) { RefocusWindow(want, true); Thread.Sleep(60); }
            AnimatedMove(x, y, GetI(a, "dur", 140));
            Thread.Sleep(GetI(a, "settleMs", 90));
            IntPtr under = InputPointReceiver();
            IntPtr target = want != IntPtr.Zero ? want : TopLevel(under);
            if (!SameInputFamily(target, under))
                throw new Exception("precondition failed (COVERED): the pixel belongs to \"" + Short(WinTitleOf(under), 40) + "\" (pid " +
                    PidOf(under) + "), not to the window you aimed at. NOTHING was clicked.");
            using (GuardReceiver(under, InputWindowPid(under), false))
            {
                SendMouse(Native.MOUSEEVENTF_LEFTDOWN, 0, 0, 0);
                Thread.Sleep(30);
                SendMouse(Native.MOUSEEVENTF_LEFTUP, 0, 0, 0);
            }
            // The click moved focus inside this app: confirm the foreground as the observation
            // target, or the capture that must prove the field would be refused as unconfirmed.
            IntPtr fgTop = TopLevel(Native.GetForegroundWindow());
            if (fgTop != IntPtr.Zero)
            {
                SetSticky(fgTop);
                _kickoffFocus.Confirm(fgTop.ToInt64(), PidOf(fgTop));
            }
            EndActuationForReadback();
            Thread.Sleep(GetI(a, "readDelayMs", 180));
            Dictionary<string, object> focused = FocusedElementReport();
            Dictionary<string, object> caret = CaretReport();
            object rawType;
            string controlType = focused.TryGetValue("controlType", out rawType) ? Convert.ToString(rawType) : null;
            bool textTarget = controlType != null &&
                (controlType.IndexOf("Edit", StringComparison.OrdinalIgnoreCase) >= 0 ||
                 controlType.IndexOf("Document", StringComparison.OrdinalIgnoreCase) >= 0);
            bool caretVisible = caret.ContainsKey("available") && Convert.ToBoolean(caret["available"]);
            // UNCERTAIN CASE: the OS reports no caret (browser content, some editors). Fall back to
            // the one property a caret always has — it blinks: two tight crops 260 ms apart differ.
            bool blink = false;
            if (!caretVisible && GetB(a, "verifyCaret", true))
            {
                int bx = Math.Max(0, x - 30), by = Math.Max(0, y - 16);
                byte[] first = FrameSignatureRect(bx, by, 60, 32, 2);
                Thread.Sleep(260);
                byte[] second = FrameSignatureRect(bx, by, 60, 32, 2);
                blink = first != null && second != null && first.Length == second.Length && SigDiffPct(first, second, 8) >= 0.05;
            }
            bool verified = textTarget && (caretVisible || blink);
            return Dict(
                "clicked", Dict("x", x, "y", y),
                "receiver", under == IntPtr.Zero ? null : (object)(Short(WinTitleOf(under), 40) + " (pid " + PidOf(under) + ")"),
                "focused", focused,
                "textTarget", textTarget,
                "caret", caret,
                "caretVerified", caretVisible,
                "caretBlink", blink,
                "verified", verified,
                "reason", verified ? null : (textTarget
                    ? "focus reached a text control but no caret is provable; capture the field, click it again, and re-check before typing"
                    : "focus landed on a non-text control (" + (controlType ?? "unknown") + "); click a field before typing"));
        }

        static Dictionary<string, object> WindowOp(Dictionary<string, object> a)
        {
            IntPtr h = FindHwnd(a);
            if (h == IntPtr.Zero) throw new Exception("window not found");
            HostGuard(h, "windowOp");
            string op = GetS(a, "op", "minimize");
            AgentActing(a, "windowOp");
            MarkMutation();
            // Closing/minimizing/hiding the host is never negotiable: debug mode exists so the agent
            // can click a sidebar to debug a plugin, not so it can make its own window disappear.
            // The LooksLikeHarness fallback covers a worker launched WITHOUT host identity (CLI,
            // MCP, a test harness): it must not be able to close the Harness by accident either.
            bool harnessTarget = IsHostWindow(h) || (!HostGuardConfigured() && LooksLikeHarness(h));
            if ((op == "close" || op == "minimize" || op == "hide") && harnessTarget && !GetB(a, "confirmHost", false))
                throw new Exception("HOST_DEBUG_GATE: " + op + " on the agent's own Harness window is never allowed, not even in debug mode. Nothing was dispatched. (confirmHost:true is for an intentional CLI shutdown only.)");
            switch (op)
            {
                case "minimize": Native.ShowWindow(h, Native.SW_MINIMIZE); break;
                case "maximize": Native.ShowWindow(h, Native.SW_MAXIMIZE); break;
                case "restore": Native.ShowWindow(h, Native.SW_RESTORE); break;
                // deterministic placement — no mouse involved, so a coordinate test can move the
                // target to an ARBITRARY (x,y,size) and re-derive its element map from UIA.
                case "move":
                {
                    RECT cur; Native.GetWindowRect(h, out cur);
                    if (a.ContainsKey("workHwnd")) {
                        var anchor = new IntPtr(GetI(a, "workHwnd", 0));
                        if (!Native.IsWindowVisible(anchor) || Native.IsIconic(anchor) || Native.IsIconic(h) || IsZoomed(h))
                            throw new Exception("WORK_AREA_UNAVAILABLE: observe a visible work window and a restored target");
                        var screen = Screen.FromHandle(anchor);
                        var area = screen.WorkingArea;
                        Rectangle actual = Rectangle.FromLTRB(cur.Left, cur.Top, cur.Right, cur.Bottom);
                        bool moved = !area.Contains(actual);
                        if (moved) {
                            int width = Math.Min(area.Width, actual.Width), height = Math.Min(area.Height, actual.Height);
                            int x = area.Left + (area.Width - width)/2, y = area.Top + (area.Height - height)/2;
                            if (!Native.SetWindowPos(h, IntPtr.Zero, x, y, width, height, 0x0004 | 0x0010))
                                throw new Exception("WINDOW_PLACEMENT_FAILED: inspect the current window rectangle");
                            Thread.Sleep(140);
                        }
                        RECT after;
                        if (!Native.GetWindowRect(h, out after)) throw new Exception("WINDOW_UNAVAILABLE: moved window disappeared");
                        bool contained = area.Contains(Rectangle.FromLTRB(after.Left, after.Top, after.Right, after.Bottom));
                        return Dict("done", "move", "ok", contained, "moved", moved, "contained", contained, "display", screen.DeviceName, "rect", RectDict(after));
                    }
                    int mx = GetI(a, "x", cur.Left), my = GetI(a, "y", cur.Top);
                    int mw = GetI(a, "width", cur.Right - cur.Left), mh = GetI(a, "height", cur.Bottom - cur.Top);
                    if (Native.IsIconic(h)) Native.ShowWindow(h, Native.SW_RESTORE);
                    Native.SetWindowPos(h, IntPtr.Zero, mx, my, mw, mh, 0x0004 | 0x0010); // NOZORDER | NOACTIVATE
                    Thread.Sleep(140);
                    RECT nr; Native.GetWindowRect(h, out nr);
                    return Dict("done", "move", "rect", RectDict(nr));
                }
                case "close": Native.SendNotifyMessage(h, Native.WM_CLOSE, IntPtr.Zero, IntPtr.Zero); break;
                default: throw new Exception("op must be minimize|maximize|restore|close");
            }
            Thread.Sleep(80);
            return Dict("done", op);
        }

        [DllImport("user32.dll")]
        static extern bool IsZoomed(IntPtr hwnd);

        // ---------- UIA ----------
        static void AddUiGeometry(Dictionary<string, object> d, System.Windows.Rect? bounds,
            bool? offscreen, Rectangle virtualScreen)
        {
            bool valid = false;
            if (bounds.HasValue) {
                System.Windows.Rect r = bounds.Value;
                // Empty UIA rectangles contain infinities. Casting these to int
                // manufactured INT32_MIN coordinates that looked like real layout.
                valid = !r.IsEmpty && r.Width > 0 && r.Height > 0 &&
                    !Double.IsNaN(r.X) && !Double.IsNaN(r.Y) &&
                    !Double.IsNaN(r.Width) && !Double.IsNaN(r.Height) &&
                    r.X > Int32.MinValue && r.Y > Int32.MinValue &&
                    r.Right < Int32.MaxValue && r.Bottom < Int32.MaxValue &&
                    r.Width < Int32.MaxValue && r.Height < Int32.MaxValue;
                if (valid) {
                    long left = (long)Math.Floor(r.Left), top = (long)Math.Floor(r.Top);
                    long right = (long)Math.Ceiling(r.Right), bottom = (long)Math.Ceiling(r.Bottom);
                    valid = left > Int32.MinValue && top > Int32.MinValue &&
                        right - left <= Int32.MaxValue && bottom - top <= Int32.MaxValue;
                    if (valid) {
                        d["rect"] = Dict("x", (int)left, "y", (int)top, "width", (int)(right - left), "height", (int)(bottom - top));
                        d["intersectsVirtualScreen"] = r.Right > virtualScreen.Left && r.Left < virtualScreen.Right &&
                            r.Bottom > virtualScreen.Top && r.Top < virtualScreen.Bottom;
                    }
                }
            }
            d["rectValid"] = valid;
            d["isOffscreen"] = offscreen.HasValue ? (object)offscreen.Value : null;
            if (!valid) {
                d["rect"] = null;
                d["intersectsVirtualScreen"] = null;
                d["rectInvalidReason"] = bounds.HasValue ? "empty-or-invalid-provider-bounds" : "provider-bounds-unavailable";
            }
            // Neither a valid rectangle nor IsOffscreen=false proves that this
            // element owns a pixel; use the point probe for occlusion/hit testing.
        }

        // With ignoreDefaultValue=true an unsupported IsPassword property stays
        // unknown. Neither the point probe nor a full traversal may read its value.
        static bool? UiPassword(AutomationElement element)
        {
            object flag = element.GetCurrentPropertyValue(AutomationElement.IsPasswordProperty, true);
            return flag is bool ? (bool?)flag : null;
        }
        internal static void ReadPublicValue(Dictionary<string, object> row, bool? password, Func<string> read)
        {
            // null is an explicit identity component for non-text providers (e.g. scroll panes).
            row["isPassword"] = password;
            if (password != false) {
                object patterns;
                if (password == true || (row.TryGetValue("patterns", out patterns) &&
                    patterns is List<string> && ((List<string>)patterns).Contains("Value")))
                    row["valueStatus"] = "protected-or-unknown";
                return;
            }
            string value = read();
            if (value != null) row["value"] = value;
        }
        static Dictionary<string, object> ElemDict(AutomationElement e)
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            string name = "";
            try { name = e.Current.Name ?? ""; } catch { }
            if (name.Length > 160) name = name.Substring(0, 160);
            string ctype = "";
            try { if (e.Current.ControlType != null) ctype = e.Current.ControlType.ProgrammaticName.Replace("ControlType.", ""); }
            catch { }
            d["name"] = name;
            d["role"] = ctype;
            System.Windows.Rect? bounds = null;
            bool? offscreen = null;
            try { bounds = e.Current.BoundingRectangle; } catch { }
            try { offscreen = e.Current.IsOffscreen; } catch { }
            AddUiGeometry(d, bounds, offscreen, new Rectangle(
                Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN), Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN),
                Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN), Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN)));
            try { d["automationId"] = e.Current.AutomationId; } catch { }
            try { d["className"] = e.Current.ClassName; } catch { }
            try { d["runtimeId"] = String.Join(".", e.GetRuntimeId()); d["pid"] = e.Current.ProcessId; } catch { }
            bool? password = null;
            try { password = UiPassword(e); } catch { }
            try
            {
                List<string> pats = new List<string>();
                foreach (AutomationPattern p in e.GetSupportedPatterns())
                {
                    // "ValuePatternIdentifiers." / "InvokePattern" → clean short names
                    string s = p.ProgrammaticName.Replace("PatternIdentifiers", "").Replace("Pattern", "").TrimEnd('.', ' ');
                    if (s.Length > 0) pats.Add(s);
                }
                d["patterns"] = pats;
            }
            catch { }
            try
            {
                ReadPublicValue(d, password, delegate {
                    object vp;
                    return e.TryGetCurrentPattern(ValuePattern.Pattern, out vp) ? ((ValuePattern)vp).Current.Value : null;
                });
            }
            catch { }
            return d;
        }

        // ---- action discovery (opt-in) -------------------------------------------------------
        // Derived ONLY from what the element actually reports: a pattern is listed when its own
        // "Is<Pattern>PatternAvailable" property is true, and an action is listed when the pattern
        // object is really obtainable. A control that does not support something is never told it
        // does, which is the difference between a capability list and a wish list.
        //
        // This is deliberately NOT part of the default response: a broad inventory would pay a
        // provider read per element for information almost no caller needs.
        internal static List<string> UiActionsFor(AutomationElement e, UiReadBudget budget)
        {
            var actions = new List<string>();
            if (e == null) return actions;
            // Every provider access is its OWN budget.Read, so the soft budget is checked between
            // synchronous COM calls (an individual call cannot be interrupted) and each read is
            // counted once — wrapping the whole group would check only before and after it.
            Action<string> add = name => { if (!actions.Contains(name)) actions.Add(name); };

            bool enabled = BudgetBool(budget, delegate { return e.Current.IsEnabled; }, false);
            bool focusable = BudgetBool(budget, delegate { return e.Current.IsKeyboardFocusable; }, false);
            // Unknown password state is treated AS a password and unknown read-only state AS
            // read-only: a capability list must never advertise what it could not confirm.
            bool password = BudgetBool(budget, delegate { return UiPassword(e) != false; }, true);

            if (BudgetPattern(budget, e, InvokePattern.Pattern) != null && enabled) add("invoke");
            if (BudgetPattern(budget, e, TogglePattern.Pattern) != null && enabled) add("toggle");

            // ExpandCollapse: a leaf node can hold the pattern and still be unable to expand, so the
            // real ExpandCollapseState decides. Only a collapsed node can be expanded and only an
            // expanded one can be collapsed; a leaf or partially-expanded node advertises neither.
            object expandPattern = BudgetPattern(budget, e, ExpandCollapsePattern.Pattern);
            if (expandPattern != null && enabled) {
                var expand = (ExpandCollapsePattern)expandPattern;
                ExpandCollapseState state = ExpandCollapseState.LeafNode;
                try { state = budget.Read(delegate { return expand.Current.ExpandCollapseState; }); }
                catch (UiBudgetStop) { throw; }
                catch { }
                if (state == ExpandCollapseState.Collapsed) { add("expand"); }
                else if (state == ExpandCollapseState.Expanded) { add("collapse"); }
                // PartiallyExpanded: neither direction is guaranteed, so it advertises neither.
            }

            if (BudgetPattern(budget, e, ScrollItemPattern.Pattern) != null) add("scrollIntoView");
            if (BudgetPattern(budget, e, VirtualizedItemPattern.Pattern) != null) add("realize");

            // SelectionItem: add/remove only exist where the container really allows multi-select and
            // only where removing is allowed. A single-select list (or a required single selection)
            // can still `select`, but advertising add/remove there would promise something the
            // control refuses.
            object itemPattern = BudgetPattern(budget, e, SelectionItemPattern.Pattern);
            if (itemPattern != null && enabled) {
                var item = (SelectionItemPattern)itemPattern;
                add("select");
                object container = null;
                try { container = budget.Read(delegate { return item.Current.SelectionContainer; }); }
                catch (UiBudgetStop) { throw; }
                catch { }
                AutomationElement holder = container as AutomationElement;
                if (holder != null) {
                    // Read the container through its SelectionPattern: the server-side
                    // SelectionContainer element does not carry a cached property set, so a plain
                    // GetCurrentPropertyValue returns NotSupported and would silently allow
                    // add/remove that the container actually refuses.
                    bool canSelectMultiple = false, selectionRequired = false;
                    object selectionPattern = null;
                    try { selectionPattern = budget.Read(delegate { object p; return holder.TryGetCurrentPattern(SelectionPattern.Pattern, out p) ? p : null; }); }
                    catch (UiBudgetStop) { throw; }
                    catch { }
                    var selection = selectionPattern as SelectionPattern;
                    if (selection != null) {
                        try { canSelectMultiple = budget.Read(delegate { return selection.Current.CanSelectMultiple; }); }
                        catch (UiBudgetStop) { throw; }
                        catch { }
                        try { selectionRequired = budget.Read(delegate { return selection.Current.IsSelectionRequired; }); }
                        catch (UiBudgetStop) { throw; }
                        catch { }
                    } else {
                        // No SelectionPattern means multi-select cannot be confirmed: stay
                        // conservative and advertise only `select`.
                        canSelectMultiple = false;
                    }
                    // Removing is legal in more places than "multi-select and not required":
                    //   * an UNSELECTED item cannot be removed at all;
                    //   * a SELECTED item can be removed when the selection is not required;
                    //   * with a REQUIRED selection, a selected item can still be removed as long as
                    //     it is not the only remaining one (so a single-select list whose selection
                    //     is clearable still allows remove).
                    // Adding needs a container that really allows multiple selection AND an item that
                    // is not selected yet.
                    bool isSelected = false;
                    try { isSelected = budget.Read(delegate { return item.Current.IsSelected; }); }
                    catch (UiBudgetStop) { throw; }
                    catch { }

                    if (canSelectMultiple && !isSelected) add("addToSelection");

                    if (isSelected) {
                        bool canRemove;
                        if (!selectionRequired) canRemove = true;
                        else {
                            // A required selection protects only the LAST selected item, so the
                            // selected count decides — read it under the same budget.
                            int selectedCount = -1;
                            if (selection != null) {
                                try { selectedCount = budget.Read(delegate { return selection.Current.GetSelection().Length; }); }
                                catch (UiBudgetStop) { throw; }
                                catch { selectedCount = -1; }
                            }
                            // Unknown count with a required selection: stay conservative and do not
                            // advertise remove, because removing the last one would be refused.
                            canRemove = selectedCount > 1;
                        }
                        if (canRemove) add("removeFromSelection");
                    }
                }
            }

            object pattern = BudgetPattern(budget, e, ValuePattern.Pattern);
            if (pattern != null && enabled) {
                bool readOnly = BudgetBool(budget, delegate { return ((ValuePattern)pattern).Current.IsReadOnly; }, true);
                if (!readOnly && !password) add("setValue");
            } else {
                pattern = BudgetPattern(budget, e, RangeValuePattern.Pattern);
                if (pattern != null && enabled) {
                    bool readOnly = BudgetBool(budget, delegate { return ((RangeValuePattern)pattern).Current.IsReadOnly; }, true);
                    if (!readOnly && !password) add("setValue");
                }
            }

            pattern = BudgetPattern(budget, e, ScrollPattern.Pattern);
            if (pattern != null && enabled) {
                var scroll = (ScrollPattern)pattern;
                bool horizontal = BudgetBool(budget, delegate { return scroll.Current.HorizontallyScrollable; }, false);
                bool vertical = BudgetBool(budget, delegate { return scroll.Current.VerticallyScrollable; }, false);
                if (horizontal || vertical) { add("scroll"); add("setScrollPercent"); }
            }

            if (BudgetPattern(budget, e, MultipleViewPattern.Pattern) != null && enabled) add("setCurrentView");

            // Text: selectText needs a SELECTABLE, non-password control — having a TextPattern is
            // not the same thing (read-only viewers and password boxes both expose one).
            pattern = BudgetPattern(budget, e, TextPattern.Pattern);
            if (pattern != null && !password && enabled) {
                var text = (TextPattern)pattern;
                bool selectable = BudgetBool(budget, delegate { return text.SupportedTextSelection != SupportedTextSelection.None; }, false);
                if (selectable) add("selectText");
            }
            // focus follows IsKeyboardFocusable AND the enabled state: a disabled control reports
            // itself focusable on some providers yet cannot take focus, so it advertises neither.
            if (focusable && enabled) add("focus");
            return actions;
        }

        /// <summary>
        /// A property read under the caller's budget. `fallbackWhenUnreadable` decides what an
        /// UNKNOWN answer means, and it matters both ways: for a RESTRICTIVE property (IsPassword,
        /// IsReadOnly) unknown must fall back to the restrictive value, never to the permissive one,
        /// so a provider error can never advertise an action the control might refuse.
        /// </summary>
        static bool BudgetBool(UiReadBudget budget, Func<bool> read, bool fallbackWhenUnreadable)
        {
            try { return budget.Read(delegate { return read(); }); }
            catch (UiBudgetStop) { throw; }
            catch { return fallbackWhenUnreadable; }
        }

        /// <summary>
        /// Obtain one pattern under the caller's budget. UiBudgetStop is ALWAYS rethrown — a budget
        /// exhaustion must never be mistaken for "the control does not support this".
        /// </summary>
        static object BudgetPattern(UiReadBudget budget, AutomationElement e, AutomationPattern required)
        {
            try
            {
                return budget.Read(delegate
                {
                    object pattern;
                    return e.TryGetCurrentPattern(required, out pattern) ? pattern : null;
                });
            }
            catch (UiBudgetStop) { throw; }
            catch { return null; }
        }

        /// <summary>
        /// The terse parameter summary an action really takes, plus the live capability ranges a
        /// caller needs to pick a legal value (scroll axes, view ids, value bounds). Only values the
        /// provider already exposes are reported.
        /// </summary>
        internal static Dictionary<string, object> UiActionSchema(AutomationElement e, List<string> actions, UiReadBudget budget)
        {
            var schema = new Dictionary<string, object>();
            if (e == null) return schema;
            foreach (string action in actions)
            {
                switch (action)
                {
                    case "setScrollPercent":
                        schema[action] = Dict("argument", "horizontalPercent/verticalPercent (0-100, or -1 to leave that axis unchanged)");
                        break;
                    case "scroll":
                        schema[action] = Dict("argument", "value: up|down|left|right");
                        break;
                    case "setCurrentView":
                        schema[action] = Dict("argument", "value: a viewId from views");
                        break;
                    case "setValue":
                        schema[action] = Dict("argument", "value: text, or a finite number within range");
                        break;
                    case "selectText":
                        schema[action] = Dict("argument", "value + optional prefix/suffix; optional selectionType select|cursor_before|cursor_after");
                        break;
                    default:
                        schema[action] = Dict("argument", "none");
                        break;
                }
            }
            // Live capability detail: only what this control reports right now. Each provider access
            // is its own budget.Read, and UiBudgetStop is rethrown rather than swallowed.
            try
            {
                if (actions.Contains("setScrollPercent"))
                {
                    object pattern = BudgetPattern(budget, e, ScrollPattern.Pattern);
                    if (pattern != null)
                    {
                        var scroll = (ScrollPattern)pattern;
                        bool horizontal = BudgetBool(budget, delegate { return scroll.Current.HorizontallyScrollable; }, false);
                        bool vertical = BudgetBool(budget, delegate { return scroll.Current.VerticallyScrollable; }, false);
                        double? verticalPercent = null, horizontalPercent = null;
                        try { verticalPercent = budget.Read(delegate { return scroll.Current.VerticalScrollPercent; }); } catch (UiBudgetStop) { throw; } catch { }
                        try { horizontalPercent = budget.Read(delegate { return scroll.Current.HorizontalScrollPercent; }); } catch (UiBudgetStop) { throw; } catch { }
                        schema["scrollAxes"] = Dict("horizontal", horizontal, "vertical", vertical,
                            "verticalPercent", verticalPercent, "horizontalPercent", horizontalPercent);
                    }
                }
                if (actions.Contains("setCurrentView"))
                {
                    object pattern = BudgetPattern(budget, e, MultipleViewPattern.Pattern);
                    if (pattern != null)
                    {
                        var views = (MultipleViewPattern)pattern;
                        // A control may report many views; listing them is bounded so an absurd list
                        // can neither blow the response nor the budget.
                        const int maxViews = 32;
                        int[] ids = null;
                        try { ids = budget.Read(delegate { return views.Current.GetSupportedViews(); }) ?? new int[0]; }
                        catch (UiBudgetStop) { throw; } catch { }
                        if (ids != null)
                        {
                            var named = new List<object>();
                            foreach (int id in ids.Take(maxViews))
                            {
                                int viewId = id;
                                string name = null;
                                // Each view name is one more provider read, counted on its own.
                                try { name = budget.Read(delegate { return views.GetViewName(viewId); }); }
                                catch (UiBudgetStop) { throw; } catch { }
                                named.Add(Dict("id", viewId, "name", name));
                            }
                            schema["views"] = named;
                            schema["viewsTruncated"] = ids.Length > maxViews;
                            try { schema["currentView"] = budget.Read(delegate { return views.Current.CurrentView; }); }
                            catch (UiBudgetStop) { throw; } catch { }
                        }
                    }
                }
                if (actions.Contains("setValue"))
                {
                    object pattern = BudgetPattern(budget, e, RangeValuePattern.Pattern);
                    if (pattern != null)
                    {
                        var range = (RangeValuePattern)pattern;
                        double? minimum = null, maximum = null, value = null;
                        bool readOnly = false;
                        try { minimum = budget.Read(delegate { return range.Current.Minimum; }); } catch (UiBudgetStop) { throw; } catch { }
                        try { maximum = budget.Read(delegate { return range.Current.Maximum; }); } catch (UiBudgetStop) { throw; } catch { }
                        try { value = budget.Read(delegate { return range.Current.Value; }); } catch (UiBudgetStop) { throw; } catch { }
                        readOnly = BudgetBool(budget, delegate { return range.Current.IsReadOnly; }, true);
                        schema["range"] = Dict("minimum", minimum, "maximum", maximum, "value", value, "readOnly", readOnly);
                    }
                }
            }
            catch (UiBudgetStop) { throw; }
            catch { }
            return schema;
        }

        // >>>UIA-QUERY-BUDGET<<<
        // Cooperative limits between provider calls. A synchronous UIA/COM call
        // already in progress is NOT interruptible by this traversal budget.
        internal sealed class UiBudgetStop : Exception { }
        internal sealed class UiReadBudget
        {
            readonly Func<long> clock;
            readonly long started;
            readonly List<string> reasons = new List<string>();
            public readonly int BudgetMs;
            public int Calls, Scanned, UnreadableNodes, IncompleteChildLists;
            public bool HasUnreadableElements { get { return UnreadableNodes > 0 || IncompleteChildLists > 0 || reasons.Contains("provider-error"); } }
            public void Missing(bool childList)
            {
                if (childList) IncompleteChildLists++; else UnreadableNodes++;
                Mark(childList ? "incomplete-child-list" : "unreadable-element");
            }
            public long MaxCallMs;
            public UiReadBudget(int budgetMs, Func<long> now)
            { BudgetMs = Math.Max(100, Math.Min(5000, budgetMs)); clock = now; started = now(); }
            public long ElapsedMs { get { return Math.Max(0, clock() - started); } }
            public bool Truncated { get { return reasons.Count > 0; } }
            public void Mark(string reason) { if (!reasons.Contains(reason)) reasons.Add(reason); }
            public bool Continue()
            { if (ElapsedMs < BudgetMs) return true; Mark("deadline"); return false; }
            public T Read<T>(Func<T> read)
            {
                if (!Continue()) throw new UiBudgetStop();
                long before = clock(); Calls++;
                try {
                    T value = read();
                    if (!Continue()) throw new UiBudgetStop();
                    return value;
                } finally { MaxCallMs = Math.Max(MaxCallMs, Math.Max(0, clock() - before)); }
            }
            public Dictionary<string, object> Report(int maxNodes, int depth)
            {
                return Dict("budgetMs", BudgetMs, "elapsedMs", ElapsedMs, "maxNodes", maxNodes, "depth", depth,
                    "scanned", Scanned, "providerCalls", Calls, "maxCallMs", MaxCallMs,
                    "truncatedReasons", reasons.ToArray(), "singleCallInterruptible", false,
                    "unreadableNodes", UnreadableNodes, "incompleteChildLists", IncompleteChildLists,
                    "note", "Soft traversal budget checked between provider calls; one synchronous UIA/COM call can exceed it. A partial result cannot prove absence or uniqueness.");
            }
        }
        static long UiClockMs()
        { return (long)(Stopwatch.GetTimestamp() * (1000.0 / Stopwatch.Frequency)); }
        static UiReadBudget NewUiBudget(Dictionary<string, object> a)
        { return new UiReadBudget(GetI(a, "budgetMs", 1200), UiClockMs); }

        internal static void ValidateUiQueryScope(bool scoped, bool filtered, bool anchored, int depth, int maxNodes)
        {
            if (filtered && !scoped)
                throw new Exception("UIA_SCOPE_REQUIRED: filtered UIA queries require hwnd or an unambiguous window title; use computer_state to identify the window, or computer_uia at for a point probe.");
            if (!anchored && (depth > 6 || maxNodes > 300))
                throw new Exception("UIA_ANCHOR_REQUIRED: broad UIA traversal requires an observed anchor point in the requested window; use computer_uia at first, then anchor with depth/maxNodes limits. An exact id does not avoid traversal.");
        }
        internal static bool UiAnchorOwned(long requestedTop, uint requestedPid, long actualTop, uint actualPid)
        { return requestedTop != 0 && requestedPid != 0 && requestedTop == actualTop && requestedPid == actualPid; }
        static AutomationElement UiQueryRoot(Dictionary<string, object> a, IntPtr root, UiReadBudget budget)
        {
            string anchor = GetS(a, "anchor", null);
            if (String.IsNullOrWhiteSpace(anchor)) return budget.Read(delegate { return AutomationElement.FromHandle(root); });
            string[] xy = anchor.Split(','); int x, y;
            if (xy.Length != 2 || !Int32.TryParse(xy[0].Trim(), out x) || !Int32.TryParse(xy[1].Trim(), out y))
                throw new Exception("UIA_ANCHOR_INVALID: anchor must be physical screen x,y");
            POINT point; point.X = x; point.Y = y;
            uint pid = PidOf(root); IntPtr expectedTop = TopLevel(root), hit = Native.WindowFromPoint(point);
            if (!Native.IsWindow(root) || !UiAnchorOwned(expectedTop.ToInt64(), pid, TopLevel(hit).ToInt64(), PidOf(hit)))
                throw new Exception("UIA_ANCHOR_MISMATCH: anchor is not currently owned by the requested window and process; no provider query was started");
            AutomationElement element = budget.Read(delegate { return AutomationElement.FromPoint(new System.Windows.Point(x, y)); });
            IntPtr afterHit = Native.WindowFromPoint(point);
            if (element == null || budget.Read(delegate { return element.Current.ProcessId; }) != (int)pid ||
                PidOf(root) != pid || !UiAnchorOwned(expectedTop.ToInt64(), pid, TopLevel(afterHit).ToInt64(), PidOf(afterHit)))
                throw new Exception("UIA_ANCHOR_MISMATCH: provider hit or window changed during the point probe; repeat the observation");
            return element;
        }

        // Generic only so deterministic fake trees exercise the identical walk.
        // Child/sibling navigation is incremental: no FindAll collection can be
        // built before the client-side node/depth/deadline checks run.
        internal static List<T> UiWalkBounded<T>(T start, int depth, int maxNodes, int limit, UiReadBudget budget,
            Func<T, bool> matches, Func<T, T> firstChild, Func<T, T> nextSibling) where T : class
        {
            var found = new List<T>(); var queue = new Queue<KeyValuePair<T, int>>();
            if (start == null) return found;
            // A queue entry is a parent whose direct children form the next BFS
            // segment. Visit each child before asking for its next sibling: a
            // wide provider can no longer consume the budget before any match
            // in that sibling list has been inspected/materialized.
            queue.Enqueue(new KeyValuePair<T, int>(start, -1));
            while (queue.Count > 0 && budget.Scanned < maxNodes && budget.Continue())
            {
                var segment = queue.Dequeue(); int level = segment.Value + 1;
                try
                {
                    T node = segment.Value < 0 ? segment.Key : budget.Read(delegate { return firstChild(segment.Key); });
                    while (node != null && budget.Continue())
                    {
                        if (budget.Scanned >= maxNodes) { budget.Mark("max-nodes"); return found; }
                        budget.Scanned++;
                        try {
                            if (matches(node)) {
                                found.Add(node);
                                if (found.Count >= limit) { budget.Mark("match-limit"); return found; }
                            }
                            if (!budget.Continue()) return found;
                            if (level < depth) queue.Enqueue(new KeyValuePair<T, int>(node, level));
                            else {
                                try { if (budget.Read(delegate { return firstChild(node); }) != null) budget.Mark("depth"); }
                                catch (ElementNotAvailableException) { budget.Missing(true); }
                            }
                        } catch (UiBudgetStop) { return found; }
                        catch (ElementNotAvailableException) {
                            if (segment.Value < 0) throw;
                            budget.Missing(false);
                        }
                        catch { budget.Mark("provider-error"); }
                        if (segment.Value < 0) break;
                        if (budget.Scanned >= maxNodes) { budget.Mark("max-nodes"); return found; }
                        T previous = node;
                        node = budget.Read(delegate { return nextSibling(previous); });
                    }
                }
                catch (UiBudgetStop) { break; }
                catch (ElementNotAvailableException) {
                    if (segment.Value < 0) throw StaleUiSnapshot();
                    budget.Missing(true);
                }
                catch { budget.Mark("provider-error"); }
            }
            if (queue.Count > 0) budget.Mark(budget.Scanned >= maxNodes ? "max-nodes" : "pending-nodes");
            return found;
        }
        // <<<UIA-QUERY-BUDGET<<<

        static Dictionary<string, object> ElemDictBudgeted(AutomationElement e, UiReadBudget budget)
        {
            var d = new Dictionary<string, object>();
            string name = "", role = ""; System.Windows.Rect? bounds = null; bool? offscreen = null;
            try { name = budget.Read(delegate { return e.Current.Name; }) ?? ""; } catch (UiBudgetStop) { throw; } catch (ElementNotAvailableException) { throw; } catch { budget.Mark("provider-error"); }
            try { ControlType ct = budget.Read(delegate { return e.Current.ControlType; }); if (ct != null) role = ct.ProgrammaticName.Replace("ControlType.", ""); } catch (UiBudgetStop) { throw; } catch (ElementNotAvailableException) { throw; } catch { budget.Mark("provider-error"); }
            d["name"] = name.Length > 160 ? name.Substring(0, 160) : name; d["role"] = role;
            try { bounds = budget.Read(delegate { return e.Current.BoundingRectangle; }); } catch (UiBudgetStop) { throw; } catch (ElementNotAvailableException) { throw; } catch { budget.Mark("provider-error"); }
            try { offscreen = budget.Read(delegate { return e.Current.IsOffscreen; }); } catch (UiBudgetStop) { throw; } catch (ElementNotAvailableException) { throw; } catch { budget.Mark("provider-error"); }
            AddUiGeometry(d, bounds, offscreen, new Rectangle(Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN), Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN), Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN), Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN)));
            try { d["automationId"] = budget.Read(delegate { return e.Current.AutomationId; }); } catch (UiBudgetStop) { throw; } catch (ElementNotAvailableException) { throw; } catch { budget.Mark("provider-error"); }
            try { d["className"] = budget.Read(delegate { return e.Current.ClassName; }); } catch (UiBudgetStop) { throw; } catch (ElementNotAvailableException) { throw; } catch { budget.Mark("provider-error"); }
            try { d["runtimeId"] = String.Join(".", budget.Read(delegate { return e.GetRuntimeId(); })); d["pid"] = budget.Read(delegate { return e.Current.ProcessId; }); } catch (UiBudgetStop) { throw; } catch (ElementNotAvailableException) { throw; } catch { budget.Mark("provider-error"); }
            if (ForegroundGuard.Enabled && role == "RadioButton") {
                try { d["isSelected"] = ReadRadio(e, budget); }
                catch (UiBudgetStop) { throw; } catch (ElementNotAvailableException) { throw; }
                catch { } // Unavailable is never interpreted as unchecked.
            }
            bool? password = null;
            try { password = budget.Read(delegate { return UiPassword(e); }); }
            catch (UiBudgetStop) { throw; } catch (ElementNotAvailableException) { throw; } catch { budget.Mark("provider-error"); }
            try {
                var patterns = new List<string>();
                foreach (AutomationPattern pattern in budget.Read(delegate { return e.GetSupportedPatterns(); })) {
                    string text = pattern.ProgrammaticName.Replace("PatternIdentifiers", "").Replace("Pattern", "").TrimEnd('.', ' ');
                    if (text.Length > 0) patterns.Add(text);
                }
                d["patterns"] = patterns;
            } catch (UiBudgetStop) { throw; } catch (ElementNotAvailableException) { throw; } catch { budget.Mark("provider-error"); }
            try {
                ReadPublicValue(d, password, delegate {
                    object value = budget.Read(delegate { object p; return e.TryGetCurrentPattern(ValuePattern.Pattern, out p) ? p : null; });
                    return value == null ? null : budget.Read(delegate { return ((ValuePattern)value).Current.Value; });
                });
            } catch (UiBudgetStop) { throw; } catch (ElementNotAvailableException) { throw; } catch { budget.Mark("provider-error"); }
            return d;
        }

        static Dictionary<string, object> FocusedText(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero || GetAncestor(Native.GetForegroundWindow(), 2) != hwnd)
                throw new Exception("FOCUS_CHANGED: name the current foreground window");
            AutomationElement focus = AutomationElement.FocusedElement;
            AutomationElement root = AutomationElement.FromHandle(hwnd);
            AutomationElement ancestor = focus;
            for (int i = 0; i < 48 && ancestor != null && !Automation.Compare(ancestor, root); i++)
                ancestor = TreeWalker.RawViewWalker.GetParent(ancestor);
            if (ancestor == null || !Automation.Compare(ancestor, root))
                throw new Exception("FOCUS_CHANGED: the focused control is outside the named window");
            object password = focus.GetCurrentPropertyValue(AutomationElement.IsPasswordProperty, true);
            if (!(password is bool) || (bool)password) return Dict("hwnd", hwnd.ToInt64(), "textStatus", "protected-or-unknown");
            const int max = 2048;
            var result = Dict("hwnd", hwnd.ToInt64(), "id", focus.Current.AutomationId, "role", focus.Current.ControlType.ProgrammaticName,
                "selectionStatus", "unavailable", "textStatus", "unavailable");
            object pattern;
            string value = null;
            if (focus.TryGetCurrentPattern(TextPattern.Pattern, out pattern)) {
                var text = (TextPattern)pattern;
                value = text.DocumentRange.GetText(max + 1);
                if (text.SupportedTextSelection != SupportedTextSelection.None) {
                    var ranges = text.GetSelection();
                    var selections = new List<string>();
                    bool truncated = ranges.Length > 8;
                    foreach (var range in ranges.Take(8)) {
                        string part = range.GetText(max + 1);
                        truncated |= part.Length > max;
                        selections.Add(part.Substring(0, Math.Min(max, part.Length)));
                    }
                    result["selections"] = selections;
                    result["selectionStatus"] = truncated ? "truncated" : "read";
                }
            } else if (focus.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) value = ((ValuePattern)pattern).Current.Value;
            if (value != null) {
                result["value"] = value.Substring(0, Math.Min(value.Length, max));
                result["textStatus"] = value.Length > max ? "truncated" : "read";
            }
            var current = AutomationElement.FocusedElement;
            if (GetAncestor(Native.GetForegroundWindow(), 2) != hwnd || current == null || !Automation.Compare(current, focus))
                throw new Exception("FOCUS_CHANGED: capture the focused field again");
            return result;
        }

        static Exception StaleUiSnapshot()
        {
            var ex = new Exception("STALE_SNAPSHOT: window, focus or accessibility root changed. Read the window again before acting.");
            ex.Data["code"] = "STALE_SNAPSHOT"; ex.Data["outcome"] = "not-dispatched";
            return ex;
        }
        static void CheckUiWindow(IntPtr root, uint pid, bool foreground)
        {
            if (pid == 0 || !Native.IsWindow(root) || PidOf(root) != pid ||
                (foreground && Native.GetForegroundWindow() != root)) throw StaleUiSnapshot();
        }
        // A Chromium center point can hit an unrelated window or a single
        // cell. Resolve one on-screen Document under the requested window.
        // No general tree, actions, edit values, ids or targets cross this API.
        internal static int DocumentNodeLimit(Dictionary<string, object> a)
        {
            // Only omission selects the legacy budget. Never coerce a malformed
            // explicit limit into a wider scan via GetI or Convert.ToInt32.
            object value;
            if (!a.TryGetValue("maxNodes", out value)) return 500;
            if (!(value is int) || (int)value < 10 || (int)value > 300)
                throw new Exception("INVALID_ARGUMENT: document maxNodes must be an integer from 10 to 300");
            return (int)value;
        }
        static Dictionary<string, object> CoveredDocument(Dictionary<string, object> a)
        {
            int maxNodes = DocumentNodeLimit(a);
            return ReadDocument(a, new UiReadBudget(3500, UiClockMs), null, maxNodes);
        }
        static Dictionary<string, object> ReadDocument(Dictionary<string, object> a, UiReadBudget budget, string previousWitness, int maxNodes)
        {
            ForegroundGuard.Check();
            bool approved = BoundWindow.Enabled && GetB(a, "documentText", false);
            IntPtr h = new IntPtr(GetI(a, "hwnd", 0));
            uint pid = PidOf(h);
            RECT rect;
            if (!ForegroundGuard.Enabled || h == IntPtr.Zero || pid == 0 || pid != GetI(a, "expectPid", 0) ||
                h != TopLevel(h) || ClassOf(h) != "Chrome_WidgetWin_1" || (!approved && h == Native.GetForegroundWindow()) ||
                !Native.IsWindowVisible(h) || Native.IsIconic(h) || !Native.GetWindowRect(h, out rect))
                throw StaleUiSnapshot();
            string witness = UiWindowWitness(h);
            var screen = new Rectangle(Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN), Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN),
                Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN), Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN));
            if (previousWitness != null && previousWitness != witness) throw StaleUiSnapshot();
            var cache = new CacheRequest();
            cache.Add(AutomationElement.ControlTypeProperty);
            cache.Add(AutomationElement.ProcessIdProperty);
            cache.Add(AutomationElement.IsPasswordProperty);
            cache.Add(AutomationElement.IsOffscreenProperty);
            cache.Add(AutomationElement.BoundingRectangleProperty);
            var walker = TreeWalker.RawViewWalker;
            var root = budget.Read(delegate { return AutomationElement.FromHandle(h); });
            if (root == null || budget.Read(delegate { return root.Current.ProcessId; }) != pid) throw StaleUiSnapshot();
            Func<AutomationElement, AutomationElement> next = e => walker.GetNextSibling(e, cache);
            Func<AutomationElement, bool> safe = e => e.Cached.ProcessId == pid &&
                !e.Cached.IsPassword && (e.Cached.ControlType != ControlType.Edit ||
                 Object.Equals(e.GetCachedPropertyValue(AutomationElement.IsPasswordProperty, true), false));
            // UiWalkBounded compares cumulative Scanned against absolute ceilings.
            // Keep the independent discovery cap within the same overall limit.
            var documents = UiWalkBounded(root, 18, Math.Min(maxNodes, budget.Scanned + 260), 3, budget,
                delegate(AutomationElement e) {
                    return e != root && safe(e) && e.Cached.ControlType == ControlType.Document &&
                        !e.Cached.IsOffscreen && e.Cached.BoundingRectangle.Contains(
                          rect.Left + (rect.Right-rect.Left)/2, rect.Top + (rect.Bottom-rect.Top)/2);
                },
                e => e == root || (safe(e) && e.Cached.ControlType != ControlType.Document) ? walker.GetFirstChild(e, cache) : null, next);
            // Chrome can expose an unnamed accessibility surface alongside
            // the titled document. Do not inspect that surface or combine them.
            string title = WinTitleOf(h);
            Func<AutomationElement, string> docName = e => budget.Read(delegate { return e.Current.Name; });
            if (documents.Count == 2 && !budget.Truncated && !String.IsNullOrEmpty(title)) {
                var titled = documents.FindAll(d => docName(d) == title);
                if (titled.Count == 1 && documents.TrueForAll(d => d == titled[0] || String.IsNullOrEmpty(docName(d)))) {
                    var a0=documents[0].Cached.BoundingRectangle;
                    var a1=documents[1].Cached.BoundingRectangle;
                    if (Math.Abs(a0.X-a1.X)<=1 && Math.Abs(a0.Y-a1.Y)<=1 &&
                        Math.Abs(a0.Width-a1.Width)<=1 && Math.Abs(a0.Height-a1.Height)<=1)
                        documents = titled;
                }
            }
            if (documents.Count != 1 || budget.Truncated || budget.HasUnreadableElements)
                throw new Exception("BACKGROUND_UNAVAILABLE: expected one complete document");
            var doc = documents[0];
            string observedName = docName(doc);
            var labels = new List<object>();
            // Only after the document has been uniquely identified. One cached
            // element at a time; no unbounded provider-side subtree collection.
            if (approved) {
                cache.Add(AutomationElement.NameProperty);
                // Cache only the capability flag. Value is still fetched live
                // after the PID, password, visibility and bounds checks.
                cache.Add(AutomationElement.IsValuePatternAvailableProperty);
            }
            int chars = 0;
            // Some editors expose the entire editor as a Text container with
            // a static multiline child. Limit the result to that pane when
            // its bounds contain the window center.
            var panes = new List<System.Windows.Rect>();
            UiWalkBounded(doc, 36, maxNodes, approved ? 300 : 80, budget,
                delegate(AutomationElement e) {
                    var type = e.Cached.ControlType;
                    if (!safe(e) || (type != ControlType.Text && !(approved && (type == ControlType.DataItem ||
                        type == ControlType.Edit || type == ControlType.HeaderItem))) || e.Cached.IsOffscreen ||
                        !Object.Equals(e.GetCachedPropertyValue(AutomationElement.IsPasswordProperty, true), false) ||
                        !Object.Equals(e.GetCachedPropertyValue(AutomationElement.IsOffscreenProperty, true), false)) return false;
                    var bounds = e.Cached.BoundingRectangle;
                    if (bounds.IsEmpty || !doc.Cached.BoundingRectangle.Contains(bounds.X + bounds.Width/2, bounds.Y + bounds.Height/2)) return false;
                    if (approved) {
                        string label = e.Cached.Name ?? "";
                        string value = null;
                        // Suppress UIA defaults: an unavailable property is
                        // NotSupported, not evidence that the pattern is absent.
                        if ((type == ControlType.Edit || type == ControlType.Text) &&
                            !Object.Equals(e.GetCachedPropertyValue(AutomationElement.IsValuePatternAvailableProperty, true), false)) {
                            object pattern = null;
                            if (budget.Read(delegate { return e.TryGetCurrentPattern(ValuePattern.Pattern, out pattern); }))
                                value = budget.Read(delegate { return ((ValuePattern)pattern).Current.Value; });
                        }
                        if (String.IsNullOrWhiteSpace(label) && String.IsNullOrWhiteSpace(value)) return false;
                        chars += label.Length + (value == null ? 0 : value.Length);
                        if (chars > 32768 || label.Length > 8192 || (value != null && value.Length > 8192)) {
                            budget.Mark("text-limit"); throw new UiBudgetStop();
                        }
                        var entry = Dict("pid", pid, "role", type.ProgrammaticName.Replace("ControlType.", ""),
                            "isPassword", false, "isOffscreen", false, "name", label);
                        if (!String.IsNullOrWhiteSpace(value)) entry["value"] = value;
                        labels.Add(entry);
                        return true;
                    }
                    if (bounds.Contains(rect.Left+(rect.Right-rect.Left)/2,rect.Top+(rect.Bottom-rect.Top)/2) &&
                        bounds.Width > (rect.Right-rect.Left)/2 && bounds.Height > (rect.Bottom-rect.Top)/2)
                        panes.Add(bounds);
                    string name = budget.Read(delegate { return e.Current.Name; });
                    if (String.IsNullOrWhiteSpace(name)) return false;
                    if (name.Length > 160) budget.Mark("long-label");
                    var row = Dict("pid", pid, "role", "Text", "isPassword", false, "name", name.Length > 160 ? name.Substring(0,160) : name);
                    AddUiGeometry(row, bounds, false, screen);
                    labels.Add(row);
                    return true;
                }, e => safe(e) && (e == doc || e.Cached.ControlType != ControlType.Document) ? walker.GetFirstChild(e, cache) : null, next);
            if (panes.Count == 1) labels.RemoveAll(delegate(object item) {
                var row=(Dictionary<string,object>)item;
                if (!row.ContainsKey("rect")) return true;
                var pos=(Dictionary<string,object>)row["rect"];
                return !panes[0].Contains(GetI(pos,"x",0)+GetI(pos,"width",0)/2,GetI(pos,"y",0)+GetI(pos,"height",0)/2);
            });
            if (budget.Truncated || budget.HasUnreadableElements) throw new Exception("BACKGROUND_UNAVAILABLE: incomplete document traversal" +
                (approved ? " " + Json.Serialize(budget.Report(maxNodes,36)) : ""));
            if (panes.Count > 1) throw new Exception("BACKGROUND_UNAVAILABLE: ambiguous central pane");
            if (observedName != docName(doc) || witness != UiWindowWitness(h) || (!approved && h == Native.GetForegroundWindow()) ||
                Native.IsIconic(h) || !Native.IsWindowVisible(h) || doc.Current.ProcessId != pid || doc.Current.IsOffscreen ||
                doc.Current.BoundingRectangle != doc.Cached.BoundingRectangle)
                throw new Exception("BACKGROUND_UNAVAILABLE: document identity or geometry changed");
            // A just-started renderer may first publish an empty surface.
            // One refresh only, in the same verified window, with the same
            // cumulative node/time limits. Never merge two provider snapshots.
            if (labels.Count == 0) {
                if (!approved && previousWitness == null && panes.Count == 0 && budget.Scanned + 20 < maxNodes && budget.ElapsedMs + 180 < budget.BudgetMs) {
                    Thread.Sleep(150);
                    return ReadDocument(a, budget, witness, maxNodes);
                }
                throw new Exception("BACKGROUND_UNAVAILABLE: no eligible labels in document");
            }
            if (approved) return Dict("flat", labels, "hwnd", h.ToInt64(), "pid", pid, "documentOnly", true,
                "count", labels.Count, "scanned", budget.Scanned, "budget", budget.Report(maxNodes, 36),
                "truncated", false, "hasUnreadableElements", false);
            return Dict("flat", labels, "hwnd", h.ToInt64(), "pid", pid, "documentOnly", true, "truncated", false, "hasUnreadableElements", false);
        }
        static Dictionary<string, object> Uia(Dictionary<string, object> a)
        {
            if (GetB(a, "documentText", false)) {
                if (!BoundWindow.Enabled || !IsolatedTest.ControlShape("uia", a)) throw StaleUiSnapshot();
                BoundWindow.Check(a);
                return ReadDocument(a, NewUiBudget(a), null, 1200);
            }
            if (GetB(a, "coveredDocument", false)) return CoveredDocument(a);
            if (GetB(a, "focused", false)) return FocusedText(new IntPtr(GetI(a, "hwnd", 0)));
            IntPtr root = FindHwnd(a);
            int maxDepth = Math.Max(1, Math.Min(24, GetI(a, "depth", 6)));
            int maxNodes = Math.Max(10, Math.Min(1200, GetI(a, "maxNodes", 120)));
            bool query = GetB(a, "query", false), anchored = !String.IsNullOrWhiteSpace(GetS(a, "anchor", null));
            ValidateUiQueryScope(root != IntPtr.Zero, query, anchored, maxDepth, maxNodes);
            if (root == IntPtr.Zero) root = Native.GetForegroundWindow();
            if (root == IntPtr.Zero) throw new Exception("UIA_SCOPE_REQUIRED: no foreground window; specify hwnd");
            uint pid = PidOf(root);
            bool foreground = GetB(a, "requireForeground", false);
            if (a.ContainsKey("expectPid") && GetI(a, "expectPid", 0) != pid) throw StaleUiSnapshot();
            CheckUiWindow(root, pid, foreground);
            // For WPF, keep the neutral COM root alive from before the FIRST
            // managed UIA traversal. A new client at mutation time is too late.
            if (query && !foreground && root != Native.GetForegroundWindow())
                BackgroundWrite.Observe(root, pid);
            UiReadBudget budget = NewUiBudget(a);
            AutomationElement rootEl;
            try { rootEl = UiQueryRoot(a, root, budget); }
            catch (ElementNotAvailableException) { throw StaleUiSnapshot(); }
            catch (UiBudgetStop) {
                CheckUiWindow(root, pid, foreground);
                return Dict("flat", new List<object>(), "count", 0, "scanned", 0, "truncated", true, "budget", budget.Report(maxNodes, maxDepth), "hwnd", root.ToInt64(), "pid", pid);
            }
            if (rootEl == null) throw StaleUiSnapshot();
            if (query)
            {
                List<object> selected = new List<object>();
                string witness = root != IntPtr.Zero && GetB(a, "targets", false) ? UiWindowWitness(root) : null;
                var ancestorCache = new Dictionary<string, List<object>>();
                AutomationElement evidenceRoot = rootEl;
                if (witness != null && anchored) {
                    try { evidenceRoot = budget.Read(delegate { return AutomationElement.FromHandle(root); }); }
                    catch (UiBudgetStop) { evidenceRoot = null; }
                }
                string nameFilter = GetS(a, "nameContains", null), idFilter = GetS(a, "automationId", null), roleFilter = GetS(a, "role", null);
                // Action discovery is OPT-IN: only a caller that asked for `actions` pays the extra
                // provider reads per element, and a broad inventory never carries them.
                bool wantActions = GetB(a, "actions", false);
                CacheRequest selectorCache = UiSelectorCache();
                UiWalkBounded(rootEl, maxDepth, maxNodes, Math.Max(1, Math.Min(80, GetI(a, "limit", 80))), budget,
                    delegate(AutomationElement match) {
                        if (!ElementMatchesBudgeted(match, nameFilter, idFilter, roleFilter, budget)) return false;
                        var item = ElemDictBudgeted(match, budget);
                        if (wantActions) {
                            // Discovery itself is one budgeted read; the schema is a second one.
                            var discovered = budget.Read(delegate { return UiActionsFor(match, budget); });
                            item["actions"] = discovered;
                            item["actionSchema"] = budget.Read(delegate { return UiActionSchema(match, discovered, budget); });
                        }
                        if (witness != null) {
                            try {
                                if (evidenceRoot == null) throw new UiBudgetStop();
                                item["target"] = RememberUiTarget(match, root, witness, evidenceRoot, ancestorCache, item, budget);
                            }
                            catch (UiBudgetStop) { item["targetUnavailable"] = true; }
                            catch (ElementNotAvailableException) { throw; }
                            catch { item["targetUnavailable"] = true; }
                        }
                        selected.Add(item);
                        return true;
                    },
                    delegate(AutomationElement element) { return TreeWalker.RawViewWalker.GetFirstChild(element, selectorCache); },
                    delegate(AutomationElement element) { return TreeWalker.RawViewWalker.GetNextSibling(element, selectorCache); });
                if (witness != null && witness != UiWindowWitness(root)) throw new Exception("TARGET_STALE: window changed during observation; retry the query");
                CheckUiWindow(root, pid, foreground);
                return Dict("flat", selected, "count", selected.Count, "scanned", budget.Scanned, "truncated", budget.Truncated,
                    "hasUnreadableElements", budget.HasUnreadableElements, "hwnd", root.ToInt64(), "pid", pid, "budget", budget.Report(maxNodes, maxDepth));
            }
            List<object> flat = new List<object>();
            UiWalkBounded(rootEl, maxDepth, maxNodes, maxNodes + 1, budget,
                delegate(AutomationElement element) { flat.Add(ElemDictBudgeted(element, budget)); return false; },
                delegate(AutomationElement element) { return TreeWalker.RawViewWalker.GetFirstChild(element); },
                delegate(AutomationElement element) { return TreeWalker.RawViewWalker.GetNextSibling(element); });
            CheckUiWindow(root, pid, foreground);
            return Dict("root", flat.Count > 0 ? flat[0] : null, "flat", flat, "count", flat.Count,
                "hasUnreadableElements", budget.HasUnreadableElements,
                "truncated", budget.Truncated, "budget", budget.Report(maxNodes, maxDepth), "hwnd", root.ToInt64(), "pid", pid);
        }

        // Observed native identities are private to this worker, bounded, and never reconstructed
        // from model-supplied names. Rebinding is opt-in and requires complete unique evidence.
        sealed class ObservedUiTarget
        {
            public string Token, Key, Witness, RuntimeId, Evidence, AutoId, Name, Role;
            public bool? RadioSelected;
            public IntPtr Hwnd;
            public AutomationElement Element;
            public long At;
        }
        static readonly Dictionary<string, ObservedUiTarget> UiTargets = new Dictionary<string, ObservedUiTarget>();
        static readonly Dictionary<string, string> UiTargetKeys = new Dictionary<string, string>();
        static readonly Queue<string> UiTargetOrder = new Queue<string>();
        // Each bound-window witness opens a fresh handle. Never reuse a PID
        // lookup between the preflight, action and independent readback.
        static long BoundStartTicks(uint pid)
        {
            const uint SYNCHRONIZE = 0x00100000, WAIT_TIMEOUT = 258;
            IntPtr process = Native.OpenProcess(Native.PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, false, pid);
            if (process != IntPtr.Zero)
            {
                try
                {
                    long created, exited, kernel, user;
                    if (Native.GetProcessTimes(process, out created, out exited, out kernel, out user) &&
                        created > 0 && Native.WaitForSingleObject(process, 0) == WAIT_TIMEOUT)
                        return DateTime.FromFileTimeUtc(created).Ticks;
                }
                finally { Native.CloseHandle(process); }
            }
            throw new Exception("TARGET_STALE: cannot confirm live window owner; no action sent");
        }

        static string UiWindowWitness(IntPtr hwnd)
        {
            RECT rect;
            if (!Native.IsWindow(hwnd) || !Native.GetWindowRect(hwnd, out rect)) throw new Exception("TARGET_STALE: window disappeared; no action sent");
            uint pid = PidOf(hwnd);
            long started;
            if (BoundWindow.Enabled) started = BoundStartTicks(pid);
            else using (var owner = Process.GetProcessById((int)pid)) started = owner.StartTime.ToUniversalTime().Ticks;
            return Json.Serialize(new object[] { hwnd.ToInt64(), pid, started, WinTitleOf(hwnd), ClassOf(hwnd), rect.Left, rect.Top, rect.Right, rect.Bottom });
        }
        static string UiText(string text) { return (text ?? "").Normalize(NormalizationForm.FormKC).Trim(); }
        static T UiReadMaybe<T>(UiReadBudget budget, Func<T> read)
        { return budget == null ? read() : budget.Read(read); }
        static object UiSemanticPart(AutomationElement element, UiReadBudget budget = null)
        {
            return new object[] { UiReadMaybe(budget, delegate { return element.Current.ControlType; }).ProgrammaticName,
                UiText(UiReadMaybe(budget, delegate { return element.Current.Name; })),
                UiReadMaybe(budget, delegate { return element.Current.AutomationId; }), UiReadMaybe(budget, delegate { return element.Current.ClassName; }) };
        }
        static string UiTargetEvidence(AutomationElement element, IntPtr hwnd, UiReadBudget budget = null)
        {
            return UiTargetEvidence(element, UiReadMaybe(budget, delegate { return AutomationElement.FromHandle(hwnd); }), new Dictionary<string, List<object>>(), null, budget);
        }
        static string UiTargetEvidence(AutomationElement element, AutomationElement root, Dictionary<string, List<object>> cache, Dictionary<string, object> item, UiReadBudget budget = null)
        {
            var ancestors = new List<object>();
            AutomationElement current = UiReadMaybe(budget, delegate { return TreeWalker.ControlViewWalker.GetParent(element); });
            string parentId = current == null ? "" : String.Join(".", UiReadMaybe(budget, delegate { return current.GetRuntimeId(); }));
            if (parentId.Length == 0 || !cache.TryGetValue(parentId, out ancestors)) {
                ancestors = new List<object>();
                bool rooted = UiReadMaybe(budget, delegate { return Automation.Compare(element, root); });
                for (int depth = 0; current != null && depth < 24; depth++) {
                    ancestors.Add(UiSemanticPart(current, budget));
                    if (UiReadMaybe(budget, delegate { return Automation.Compare(current, root); })) { rooted = true; break; }
                    current = UiReadMaybe(budget, delegate { return TreeWalker.ControlViewWalker.GetParent(current); });
                }
                if (!rooted) throw new Exception("TARGET_STALE: control is outside the observed window or ancestry is incomplete");
                if (parentId.Length > 0) cache[parentId] = ancestors;
            }
            if (item == null) item = budget == null ? ElemDict(element) : ElemDictBudgeted(element, budget);
            var patterns = new List<string>();
            object raw;
            if (!item.TryGetValue("patterns", out raw)) throw new Exception("TARGET_STALE: native patterns unavailable");
            foreach (string pattern in (List<string>)raw) patterns.Add(pattern);
            patterns.Sort(StringComparer.Ordinal);
            // AutomationId is a separate identity channel, so a unique semantic replacement can
            // still be recognized if a provider regenerates IDs. Ancestor identities remain strict.
            return Json.Serialize(new object[] { item["role"], UiText(UiReadMaybe(budget, delegate { return element.Current.Name; })),
                item["className"], item["isPassword"], patterns, ancestors });
        }
        static string RememberUiTarget(AutomationElement element, IntPtr hwnd, string witness, AutomationElement root, Dictionary<string, List<object>> cache, Dictionary<string, object> item, UiReadBudget budget = null)
        {
            string runtimeId = GetS(item, "runtimeId", "");
            if (runtimeId.Length == 0) throw new Exception("native control has no runtime identity");
            string evidence = UiTargetEvidence(element, root, cache, item, budget);
            string autoId = GetS(item, "automationId", "");
            string key = Json.Serialize(new object[] { witness, runtimeId, evidence, autoId });
            object selected;
            bool? radioSelected = item.TryGetValue("isSelected", out selected) ? selected as bool? : null;
            string existing; ObservedUiTarget old;
            if (UiTargetKeys.TryGetValue(key, out existing) && UiTargets.TryGetValue(existing, out old)) {
                old.Element = element; old.RadioSelected = radioSelected; old.At = NowMs(); return existing;
            }
            string token = "T" + Guid.NewGuid().ToString("N");
            var target = new ObservedUiTarget { Token = token, Key = key, Hwnd = hwnd, Witness = witness, RuntimeId = runtimeId,
                Evidence = evidence, AutoId = autoId, Name = UiReadMaybe(budget, delegate { return element.Current.Name; }),
                Role = GetS(item, "role", ""), RadioSelected = radioSelected, Element = element, At = NowMs() };
            UiTargets[token] = target; UiTargetKeys[key] = token; UiTargetOrder.Enqueue(token);
            while (UiTargets.Count > 512) {
                string expired = UiTargetOrder.Dequeue(); ObservedUiTarget entry;
                if (UiTargets.TryGetValue(expired, out entry)) { UiTargets.Remove(expired); UiTargetKeys.Remove(entry.Key); }
            }
            return token;
        }
        static ObservedUiTarget GetUiTarget(string token)
        {
            ObservedUiTarget target;
            if (!UiTargets.TryGetValue(token, out target) || NowMs() - target.At > 300000)
                throw NotDispatched("TARGET_STALE", "TARGET_STALE: target expired or worker restarted; query again; no action sent");
            if (target.Witness != UiWindowWitness(target.Hwnd))
                throw NotDispatched("TARGET_STALE", "TARGET_STALE: window identity, title or bounds changed; query again; no action sent");
            return target;
        }
        static AutomationElement ResolveUiTarget(ObservedUiTarget target, bool rebind, int depth, int budget, out string mode, out int seen,
            UiReadBudget readBudget = null, Dictionary<string, object> scope = null)
        {
            if (readBudget == null) readBudget = new UiReadBudget(1200, UiClockMs);
            mode = "runtime-id"; seen = 0;
            try {
                if (String.Join(".", readBudget.Read(delegate { return target.Element.GetRuntimeId(); })) == target.RuntimeId &&
                    readBudget.Read(delegate { return target.Element.Current.AutomationId; }) == target.AutoId && UiTargetEvidence(target.Element, target.Hwnd, readBudget) == target.Evidence)
                    return target.Element;
            } catch (UiBudgetStop) { throw; } catch { }
            if (!rebind) throw new Exception("TARGET_STALE: observed control was replaced or changed; query again or explicitly request rebind; no action sent");
            var start = scope == null ? readBudget.Read(delegate { return AutomationElement.FromHandle(target.Hwnd); }) : UiQueryRoot(scope, target.Hwnd, readBudget);
            bool truncated; int visited;
            List<AutomationElement> candidates = new List<AutomationElement>();
            if (!String.IsNullOrEmpty(target.AutoId)) {
                candidates = FindUiMatchesBudgeted(start, null, target.AutoId, null, depth, budget, budget, readBudget, out visited, out truncated);
                seen += visited;
                if (truncated) throw new Exception("INCOMPLETE_UIA_SEARCH: cannot prove unique target recovery; no action sent");
                if (candidates.Count > 1) throw new Exception("AMBIGUOUS_UIA_TARGET: native identity matches multiple controls; no action sent");
                if (candidates.Count == 1) {
                    if (UiTargetEvidence(candidates[0], target.Hwnd, readBudget) != target.Evidence)
                        throw new Exception("TARGET_SEMANTICS_CHANGED: native ID now names a different control/context; no action sent");
                    mode = "native-identifier";
                }
            }
            if (candidates.Count == 0) {
                if (String.IsNullOrWhiteSpace(target.Name)) throw new Exception("TARGET_STALE: target has no usable semantic name; no action sent");
                var matches = FindUiMatchesBudgeted(start, target.Name, null, target.Role, depth, budget, budget, readBudget, out visited, out truncated);
                seen += visited;
                if (truncated) throw new Exception("INCOMPLETE_UIA_SEARCH: cannot prove unique semantic recovery; no action sent");
                foreach (AutomationElement element in matches)
                    if (UiTargetEvidence(element, target.Hwnd, readBudget) == target.Evidence) candidates.Add(element);
                if (candidates.Count > 1) throw new Exception("AMBIGUOUS_UIA_TARGET: semantic recovery matches multiple controls; no action sent");
                if (candidates.Count == 0) throw new Exception("TARGET_STALE: no control retains the observed identity/context; no action sent");
                mode = "semantic";
            }
            if (target.Witness != UiWindowWitness(target.Hwnd)) throw new Exception("TARGET_STALE: window changed during recovery; no action sent");
            return candidates[0];
        }

        // ---------- low-level UI action: drive a control through its accessibility pattern ----------
        // The cheapest click is the one that never happens. When a control exposes a UIA
        // pattern, pressing it costs one COM call: no pointer travel, no focus games, no zoom
        // level to keep straight — and it either works or throws, so there is nothing to
        // verify with a screenshot. Tabs, buttons, checkboxes, combos, list items and text
        // fields all expose one. Use it for: selecting a browser tab, pressing a dialog
        // button, expanding a dropdown, filling a field.
        static bool ElementMatches(AutomationElement e, string nameFilter, string autoIdFilter, string roleFilter)
        {
            return ElementMatchesBudgeted(e, nameFilter, autoIdFilter, roleFilter, null);
        }
        static CacheRequest UiSelectorCache()
        {
            // Only the current navigated element, never a cached subtree. This
            // batches the three selector properties into the navigation call.
            var cache = new CacheRequest(); cache.TreeScope = TreeScope.Element;
            cache.AutomationElementMode = AutomationElementMode.Full;
            cache.Add(AutomationElement.NameProperty); cache.Add(AutomationElement.AutomationIdProperty);
            cache.Add(AutomationElement.ControlTypeProperty); return cache;
        }
        static T UiSelectorRead<T>(UiReadBudget budget, Func<T> cached, Func<T> current)
        {
            if (budget != null && !budget.Continue()) throw new UiBudgetStop();
            try { return cached(); }
            catch (InvalidOperationException) { return UiReadMaybe(budget, current); }
        }
        static bool ElementMatchesBudgeted(AutomationElement e, string nameFilter, string autoIdFilter, string roleFilter, UiReadBudget budget)
        {
            if (autoIdFilter != null && !String.Equals(UiSelectorRead(budget, delegate { return e.Cached.AutomationId; }, delegate { return e.Current.AutomationId; }), autoIdFilter, StringComparison.Ordinal)) return false;
            if (roleFilter != null && !String.Equals(UiSelectorRead(budget, delegate { return e.Cached.ControlType; }, delegate { return e.Current.ControlType; }).ProgrammaticName.Replace("ControlType.", ""), roleFilter, StringComparison.OrdinalIgnoreCase)) return false;
            if (nameFilter != null && (UiSelectorRead(budget, delegate { return e.Cached.Name; }, delegate { return e.Current.Name; }) ?? "").IndexOf(nameFilter, StringComparison.OrdinalIgnoreCase) < 0) return false;
            return true;
        }

        // Filter before materializing patterns, values and rectangles. Bounds apply
        // to visited nodes as well as matches, so a rare selector cannot scan forever.
        static List<AutomationElement> FindUiMatches(AutomationElement start, string name, string autoId,
            string role, int depth, int maxNodes, int limit, out int seen, out bool truncated)
        {
            return FindUiMatchesBudgeted(start, name, autoId, role, depth, maxNodes, limit,
                new UiReadBudget(1200, UiClockMs), out seen, out truncated);
        }
        static List<AutomationElement> FindUiMatchesBudgeted(AutomationElement start, string name, string autoId,
            string role, int depth, int maxNodes, int limit, UiReadBudget budget, out int seen, out bool truncated)
        {
            int before = budget.Scanned;
            CacheRequest selectorCache = UiSelectorCache();
            var matches = UiWalkBounded(start, depth, maxNodes, limit, budget,
                delegate(AutomationElement element) { return ElementMatchesBudgeted(element, name, autoId, role, budget); },
                delegate(AutomationElement element) { return TreeWalker.RawViewWalker.GetFirstChild(element, selectorCache); },
                delegate(AutomationElement element) { return TreeWalker.RawViewWalker.GetNextSibling(element, selectorCache); });
            seen = budget.Scanned - before; truncated = budget.Truncated;
            return matches;
        }

        /// <summary>
        /// Describe an element only if it still answers. Used after an action that may invalidate
        /// it (Realize): a dead element must not turn a successful action into a failed one.
        /// </summary>
        static Dictionary<string, object> SafeElemDict(AutomationElement e, Dictionary<string, object> receipt)
        {
            try { return ElemDict(e); }
            catch (Exception error)
            {
                receipt["elementUnavailable"] = error.GetType().Name;
                return null;
            }
        }

        /// <summary>
        /// One axis of a scroll percentage: absent or -1 means "leave this axis unchanged"
        /// (ScrollPattern.NoScroll), anything else must be a finite 0..100. A rejected value never
        /// reaches the provider.
        /// </summary>
        static bool TryScrollPercent(string text, out double value)
        {
            value = ScrollPattern.NoScroll;
            if (text == null) return true;
            string trimmed = text.Trim();
            if (trimmed.Length == 0) return true;
            if (!Double.TryParse(trimmed, System.Globalization.NumberStyles.Float,
                    System.Globalization.CultureInfo.InvariantCulture, out value)) return false;
            if (Double.IsNaN(value) || Double.IsInfinity(value)) return false;
            if (value == ScrollPattern.NoScroll) return true;
            return value >= 0 && value <= 100;
        }

        /// <summary>
        /// Locate the exact passage and return its range WITHOUT committing anything: no MarkMutation,
        /// no Select. The caller validates, folds if asked, and then commits with exactly ONE
        /// Select() — a request must produce one selection change, not two.
        /// </summary>
        static TextPatternRange SelectExactText(TextPattern pattern, string value, string prefix, string suffix)
        {
            if (String.IsNullOrEmpty(value)) throw new Exception("selectText requires nonempty text in value");
            if (pattern.SupportedTextSelection == SupportedTextSelection.None)
                throw new Exception("Text selection is unavailable on this control.");
            var document = pattern.DocumentRange;
            string needle = prefix + value + suffix;
            var match = document.FindText(needle, false, false);
            if (match == null) throw new Exception("TEXT_NOT_FOUND: no matching passage in this control");
            var rest = document.Clone();
            rest.MoveEndpointByRange(TextPatternRangeEndpoint.Start, match, TextPatternRangeEndpoint.Start);
            if (rest.MoveEndpointByUnit(TextPatternRangeEndpoint.Start, TextUnit.Character, 1) != 1 ||
                rest.FindText(needle, false, false) != null)
                throw new Exception("AMBIGUOUS_TEXT: supply more adjacent prefix or suffix text");
            if (prefix.Length > 0)
                match.MoveEndpointByRange(TextPatternRangeEndpoint.Start, match.FindText(prefix, false, false), TextPatternRangeEndpoint.End);
            if (suffix.Length > 0)
                match.MoveEndpointByRange(TextPatternRangeEndpoint.End, match.FindText(suffix, true, false), TextPatternRangeEndpoint.Start);
            if (match.GetText(value.Length + 1) != value) throw new Exception("TEXT_CHANGED: query the passage again");
            return match;
        }

        // Narrow projection of the Windows UIAutomationClient COM interfaces. The
        // omitted slots retain the system vtable layout, so the .NET 4.x worker
        // needs neither registration changes nor a separate interop assembly.
        // Only this client suppresses automatic focus. A failed background action
        // must never fall through to the default managed UIA client.
        [ComImport, Guid("E22AD333-B25F-460C-83D0-0581107395C9")]
        class QuietAutomation8 { }
        [ComImport, Guid("34723AFF-0C9D-49D0-9896-7AB52DF8CD8A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IQuietAutomation2
        {
            void _VtblGap1_3();
            [return: MarshalAs(UnmanagedType.Interface)] IQuietElement ElementFromHandle(IntPtr hwnd);
            void _VtblGap2_16();
            [return: MarshalAs(UnmanagedType.Interface)] IQuietCondition CreatePropertyCondition(int id, [MarshalAs(UnmanagedType.Struct)] object value);
            void _VtblGap3_34();
            int AutoSetFocus { get; set; }
        }
        [ComImport, Guid("352FFBA8-0973-437C-A61F-F64CAFD81DF9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IQuietCondition { }
        [ComImport, Guid("D22108AA-8AC5-49A5-837B-37BBB3D7591E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IQuietElement
        {
            void _VtblGap1_1();
            [return: MarshalAs(UnmanagedType.SafeArray, SafeArraySubType = VarEnum.VT_INT)] int[] GetRuntimeId();
            [return: MarshalAs(UnmanagedType.Interface)] IQuietElement FindFirst(int scope, [MarshalAs(UnmanagedType.Interface)] IQuietCondition condition);
            void _VtblGap2_10();
            [return: MarshalAs(UnmanagedType.IUnknown)] object GetCurrentPattern(int id);
            void _VtblGap3_3();
            int CurrentProcessId { get; }
            int CurrentControlType { get; }
            void _VtblGap4_6();
            int CurrentIsEnabled { get; }
            void _VtblGap5_6();
            int CurrentIsPassword { get; }
            IntPtr CurrentNativeWindowHandle { get; }
        }
        [ComImport, Guid("FB377FBE-8EA6-46D5-9C73-6499642D3059"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IQuietInvoke { void Invoke(); }
        [ComImport, Guid("A8EFA66A-0FDA-421A-9194-38021F3578EA"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IQuietSelectionItem
        {
            void Select();
            void _VtblGap1_2();
            int CurrentIsSelected { get; }
        }
        [ComImport, Guid("A94CD8B1-0844-4CD6-9D2D-640537AB39E9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IQuietValue
        {
            void SetValue([MarshalAs(UnmanagedType.BStr)] string text);
            void _VtblGap1_1();
            int CurrentIsReadOnly { get; }
        }

        [DllImport("user32.dll")] static extern bool IsChild(IntPtr parent, IntPtr control);
        [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr control);
        [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr parent, int id);
        [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW", ExactSpelling = true)]
        static extern IntPtr ControlMessage(IntPtr control, uint message, UIntPtr wParam, IntPtr lParam, uint flags, uint ms, out UIntPtr result);
        [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW", ExactSpelling = true, CharSet = CharSet.Unicode)]
        static extern IntPtr ControlText(IntPtr control, uint message, UIntPtr wParam, string text, uint flags, uint ms, out UIntPtr result);

        // .NET Framework owner-drawn RadioButton exposes its managed Checked
        // state through MSAA. Its default action calls RadioButton.PerformClick
        // directly. BM_SETCHECK changes only native state, and BN_CLICKED is
        // ignored. Never send input messages or try a second provider on error.
        // IAccessible starts with IDispatch's four additional slots.
        [ComImport, Guid("618736E0-3C3D-11CF-810C-00AA00389B71"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IRadioAccessible
        {
            void _VtblGap1_10();
            [return: MarshalAs(UnmanagedType.Struct)] object Role([MarshalAs(UnmanagedType.Struct)] object child);
            [return: MarshalAs(UnmanagedType.Struct)] object State([MarshalAs(UnmanagedType.Struct)] object child);
            void _VtblGap2_10();
            void DoDefaultAction([MarshalAs(UnmanagedType.Struct)] object child);
        }
        [DllImport("oleacc.dll")]
        static extern int AccessibleObjectFromWindow(IntPtr hwnd, uint objectId, ref Guid iid,
            [MarshalAs(UnmanagedType.Interface)] out IRadioAccessible accessible);
        [DllImport("oleacc.dll")]
        static extern int WindowFromAccessibleObject([MarshalAs(UnmanagedType.Interface)] IRadioAccessible accessible, out IntPtr hwnd);

        static bool FormsRadio(IntPtr control)
        {
            return control != IntPtr.Zero && ClassOf(control).StartsWith("WindowsForms10.BUTTON.", StringComparison.OrdinalIgnoreCase) &&
                (Native.GetWindowLong(control, -16) & 15) == 11; // BS_OWNERDRAW
        }
        static IRadioAccessible RadioObject(IntPtr control)
        {
            Guid iid = typeof(IRadioAccessible).GUID;
            IRadioAccessible item;
            IntPtr owner;
            if (!FormsRadio(control) || AccessibleObjectFromWindow(control, 0xfffffffc, ref iid, out item) != 0 ||
                item == null || WindowFromAccessibleObject(item, out owner) != 0 || owner != control)
                throw new InvalidOperationException();
            return item;
        }
        static bool CheckedRadio(IRadioAccessible item)
        {
            // CHILDID_SELF, ROLE_SYSTEM_RADIOBUTTON, STATE_SYSTEM_CHECKED.
            object role = item.Role(0), state = item.State(0);
            if (!(role is int) || (int)role != 0x2d || !(state is int) ||
                ((int)state & 0x18061) != 0) throw new InvalidOperationException();
            return ((int)state & 0x10) != 0;
        }
        static bool ReadRadio(AutomationElement element, UiReadBudget budget)
        {
            IntPtr control = new IntPtr(UiReadMaybe(budget, delegate { return element.Current.NativeWindowHandle; }));
            if (FormsRadio(control)) {
                if (PidOf(control) != UiReadMaybe(budget, delegate { return element.Current.ProcessId; }))
                    throw new InvalidOperationException();
                var item = UiReadMaybe(budget, delegate { return RadioObject(control); });
                return UiReadMaybe(budget, delegate { return CheckedRadio(item); });
            }
            object selected = UiReadMaybe(budget, delegate {
                return element.GetCurrentPropertyValue(SelectionItemPattern.IsSelectedProperty, true);
            });
            if (!(selected is bool)) throw new InvalidOperationException();
            return (bool)selected;
        }

        // Same opt-in background operations as build/windows-foreground. The normal
        // desktop lease, host guard, interruption checks and UIA scope remain in force.
        sealed class BackgroundWrite
        {
            readonly IntPtr window, foreground;
            readonly uint pid, foregroundPid;
            readonly string witness;

            static Exception Refuse()
            {
                return NotDispatched("BACKGROUND_UNAVAILABLE", "No verified background path for this control. Stop without activating or switching routes. No input sent.");
            }

            internal BackgroundWrite(IntPtr root)
            {
                window = root;
                pid = PidOf(window);
                foreground = Native.GetForegroundWindow();
                foregroundPid = PidOf(foreground);
                CheckFocus();
                witness = UiWindowWitness(window);
                CheckWindow();
            }

            internal void CheckFocus()
            {
                ForegroundGuard.Check();
                if (BoundWindow.Enabled) BoundWindow.Check();
                if (IsolatedTest.Enabled) {
                    if (window != IsolatedTest.Window || pid != IsolatedTest.Pid || foreground != IntPtr.Zero) throw Refuse();
                    return;
                }
                if (window == IntPtr.Zero || foreground == IntPtr.Zero || foregroundPid == 0 ||
                    foreground == window || !Native.IsWindow(foreground) ||
                    PidOf(foreground) != foregroundPid || Native.GetForegroundWindow() != foreground ||
                    GetAncestor(foreground, 3) == GetAncestor(window, 3))
                    throw InputInterrupted("BACKGROUND_FOCUS", _operationDispatched
                        ? "Foreground changed or became unknown after submission. Stop input, read back only, never replay."
                        : "Window is foreground or the foreground is unconfirmed. Stop. No input sent.");
            }

            void CheckWindow()
            {
                Panic.Check("uiaAct");
                Panic.RequireNormalDesktop();
                CheckHumanInput();
                if (!DesktopOwned || !Panic.CycleLit || _preparedInputEpoch != Panic.InputEpoch ||
                    pid == 0 || !Native.IsWindow(window) || PidOf(window) != pid ||
                    GetAncestor(window, 2) != window || !Native.IsWindowVisible(window) ||
                    Native.IsIconic(window) || !Native.IsWindowEnabled(window) ||
                    UiWindowWitness(window) != witness) throw Refuse();
                HostGuard(window, "uiaAct");
                CheckFocus();
            }

            static bool StandardClass(string name, string kind)
            {
                return name.Equals(kind, StringComparison.OrdinalIgnoreCase) ||
                    name.StartsWith("WindowsForms10." + kind + ".", StringComparison.OrdinalIgnoreCase);
            }

            void VerifyChild(IntPtr control, IntPtr parent, string name)
            {
                CheckWindow();
                if (control == IntPtr.Zero || parent == IntPtr.Zero || !IsChild(window, control) ||
                    GetAncestor(control, 2) != window || Native.GetParent(control) != parent ||
                    ClassOf(control) != name || PidOf(control) != pid || PidOf(parent) != pid ||
                    !Native.IsWindowVisible(control)) throw Refuse();
                IntPtr current = control;
                for (int depth = 0; depth < 32; depth++) {
                    if (current == IntPtr.Zero || PidOf(current) != pid || !Native.IsWindowEnabled(current)) throw Refuse();
                    if (current == window) return;
                    current = Native.GetParent(current);
                }
                throw Refuse();
            }

            string NativeControl(IntPtr control, string name, bool edit, string text)
            {
                IntPtr parent = Native.GetParent(control);
                VerifyChild(control, parent, name);
                const uint flags = 0x22; // SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT
                UIntPtr result;
                if (edit) {
                    // ES_PASSWORD, ES_READONLY, EM_GETPASSWORDCHAR, EM_GETLIMITTEXT.
                    UIntPtr password, limit;
                    if ((Native.GetWindowLong(control, -16) & 0x820) != 0 ||
                        ControlMessage(control, 0xd2, UIntPtr.Zero, IntPtr.Zero, flags, 400, out password) == IntPtr.Zero ||
                        password != UIntPtr.Zero ||
                        ControlMessage(control, 0xd5, UIntPtr.Zero, IntPtr.Zero, flags, 400, out limit) == IntPtr.Zero ||
                        (ulong)text.Length > limit.ToUInt64()) throw Refuse();
                    VerifyChild(control, parent, name);
                    if ((Native.GetWindowLong(control, -16) & 0x820) != 0) throw Refuse();
                    CheckFocus();
                    MarkMutation();
                    if (ControlText(control, 0x000c, UIntPtr.Zero, text, flags, 1500, out result) == IntPtr.Zero ||
                        result.ToUInt64() != 1) throw Uncertain();
                    return "WM_SETTEXT";
                }
                // Only push and default buttons, or a WinForms owner-drawn Button.
                // UIA control type and Invoke support are checked by the caller.
                int style = Native.GetWindowLong(control, -16) & 15;
                int id = GetDlgCtrlID(control);
                if ((style != 0 && style != 1 && !(style == 11 && name.StartsWith("WindowsForms10.", StringComparison.OrdinalIgnoreCase))) ||
                    id == 0 || id == -1 || GetDlgItem(parent, id) != control) throw Refuse();
                VerifyChild(control, parent, name);
                if (GetDlgCtrlID(control) != id || GetDlgItem(parent, id) != control ||
                    (Native.GetWindowLong(control, -16) & 15) != style) throw Refuse();
                CheckFocus();
                MarkMutation();
                if (ControlMessage(parent, 0x0111, (UIntPtr)(uint)(id & 0xffff), control, flags, 1500, out result) == IntPtr.Zero)
                    throw Uncertain();
                return "WM_COMMAND.BN_CLICKED";
            }

            static Exception Uncertain()
            {
                return InputInterrupted("BACKGROUND_UNCONFIRMED", "The submitted control action did not confirm delivery. Stop input, read back if allowed, never replay.");
            }

            // The main worker is STA for clipboard support. All COM client work is
            // serialized on its own MTA. Only scalar identity data crosses threads.
            // The submitter waits until dispatch has finished, even on cancellation.
            sealed class AutomationThread
            {
                readonly BlockingCollection<Action> work = new BlockingCollection<Action>();
                internal AutomationThread()
                {
                    var thread = new Thread(delegate() {
                        foreach (Action next in work.GetConsumingEnumerable()) next();
                    });
                    thread.IsBackground = true;
                    thread.SetApartmentState(ApartmentState.MTA);
                    thread.Start();
                }
                internal T Run<T>(Func<T> action)
                {
                    var done = new TaskCompletionSource<T>();
                    work.Add(delegate {
                        try { done.SetResult(action()); }
                        catch (Exception e) { done.SetException(e); }
                    });
                    return done.Task.GetAwaiter().GetResult();
                }
                // Ownership release can be requested by the input hook. Never
                // block that thread on COM or run cleanup inside a live call.
                internal void Forget() { work.Add(ReleaseRoot); }
            }
            static readonly Lazy<AutomationThread> Mta = new Lazy<AutomationThread>(() => new AutomationThread());
            // One root per current desktop lease. No child or pattern is retained.
            [ThreadStatic] static IQuietAutomation2 client;
            [ThreadStatic] static IQuietElement root;
            [ThreadStatic] static string rootWitness;
            static void ReleaseRoot()
            {
                // Only our own two RCWs are released, on their owning apartment.
                var oldRoot = root;
                var oldClient = client;
                root = null; client = null; rootWitness = null;
                try { if (oldRoot != null) Marshal.ReleaseComObject(oldRoot); } catch (Exception) { }
                try { if (oldClient != null) Marshal.ReleaseComObject(oldClient); } catch (Exception) { }
            }
            internal static void ReleaseObservation()
            {
                if (Mta.IsValueCreated) Mta.Value.Forget();
            }
            static void BindRoot(IntPtr window, uint pid, string witness)
            {
                if (witness != rootWitness || root == null || client == null) {
                    ReleaseRoot();
                    try {
                        client = (IQuietAutomation2)new QuietAutomation8();
                        client.AutoSetFocus = 0;
                        if (client.AutoSetFocus != 0) throw Refuse();
                        root = client.ElementFromHandle(window);
                        if (root == null || root.CurrentNativeWindowHandle != window || root.CurrentProcessId != pid)
                            throw Refuse();
                        rootWitness = witness;
                    } catch { ReleaseRoot(); throw; }
                }
                if (client.AutoSetFocus != 0 || root.CurrentNativeWindowHandle != window || root.CurrentProcessId != pid)
                    throw Refuse();
            }
            internal static void Observe(IntPtr window, uint pid)
            {
                if (!ClassOf(window).StartsWith("HwndWrapper[", StringComparison.Ordinal)) return;
                try {
                    string identity = UiWindowWitness(window);
                    Mta.Value.Run(delegate { BindRoot(window, pid, identity); return true; });
                } catch (Exception) {
                    // Read-only UIA is still available without this optional path.
                    ReleaseObservation();
                }
            }
            internal void Prepare()
            {
                if (ClassOf(window).StartsWith("HwndWrapper[", StringComparison.Ordinal))
                    Mta.Value.Run(delegate { BindRoot(window, pid, witness); return true; });
            }
            string QuietPattern(int[] runtimeId, int type, bool edit, string text)
            {
                CheckWindow();
                BindRoot(window, pid, witness);
                if (client.AutoSetFocus != 0 || root.CurrentNativeWindowHandle != window ||
                    root.CurrentProcessId != pid) throw Refuse();
                var condition = client.CreatePropertyCondition(AutomationElement.RuntimeIdProperty.Id, runtimeId);
                if (condition == null) throw Refuse();
                var match = root.FindFirst((int)TreeScope.Subtree, condition);
                if (match == null || match.CurrentProcessId != pid || match.CurrentControlType != type ||
                    match.CurrentIsEnabled == 0 || !runtimeId.SequenceEqual(match.GetRuntimeId())) throw Refuse();
                var pattern = match.GetCurrentPattern(edit ? ValuePattern.Pattern.Id : InvokePattern.Pattern.Id);
                var setter = pattern as IQuietValue;
                var button = pattern as IQuietInvoke;
                if (edit ? (setter == null || setter.CurrentIsReadOnly != 0 || match.CurrentIsPassword != 0) : button == null)
                    throw Refuse();
                if (client.AutoSetFocus != 0 || !runtimeId.SequenceEqual(match.GetRuntimeId())) throw Refuse();
                CheckWindow();
                MarkMutation();
                if (edit) setter.SetValue(text); else button.Invoke();
                return edit ? "UIA.NoAutoFocus.SetValue" : "UIA.NoAutoFocus.Invoke";
            }

            string QuietRadio(int[] id, IntPtr control, bool wasSelected)
            {
                CheckWindow();
                BindRoot(window, pid, witness);
                var condition = client.CreatePropertyCondition(AutomationElement.RuntimeIdProperty.Id, id);
                if (condition == null) throw Refuse();
                var match = root.FindFirst((int)TreeScope.Descendants, condition);
                if (match == null || !id.SequenceEqual(match.GetRuntimeId())) throw Refuse();
                var item = match.GetCurrentPattern(SelectionItemPattern.Pattern.Id) as IQuietSelectionItem;
                if (item == null) throw Refuse();
                bool selected = item.CurrentIsSelected != 0;
                if (client.AutoSetFocus != 0 || root.CurrentProcessId != pid || root.CurrentNativeWindowHandle != window ||
                    match.CurrentProcessId != pid || match.CurrentControlType != ControlType.RadioButton.Id ||
                    match.CurrentNativeWindowHandle != control || match.CurrentIsEnabled == 0 ||
                    !id.SequenceEqual(match.GetRuntimeId()) || (wasSelected && !selected)) throw Refuse();
                CheckWindow();
                if (selected) return "AlreadySelected";
                MarkMutation();
                item.Select();
                return "UIA.NoAutoFocus.SelectionItem.Select";
            }

            internal string SelectRadio(AutomationElement found, ObservedUiTarget observed)
            {
                CheckWindow();
                int[] id = found.GetRuntimeId();
                if (observed == null || observed.Hwnd != window || observed.Witness != witness ||
                    observed.Role != "RadioButton" || !observed.RadioSelected.HasValue ||
                    id == null || id.Length == 0 || String.Join(".", id) != observed.RuntimeId ||
                    found.Current.ProcessId != pid || found.Current.ControlType != ControlType.RadioButton ||
                    !found.Current.IsEnabled) throw Refuse();
                bool wasSelected = observed.RadioSelected.Value;
                IntPtr control = new IntPtr(found.Current.NativeWindowHandle);
                if (control != IntPtr.Zero) VerifyChild(control, Native.GetParent(control), ClassOf(control));
                if (IsolatedTest.Enabled && (control == IntPtr.Zero || !FormsRadio(control) || Native.GetParent(control) != window))
                    throw Refuse();
                if (!FormsRadio(control))
                    return Mta.Value.Run(delegate { return QuietRadio(id, control, wasSelected); });

                IntPtr parent = Native.GetParent(control);
                string name = ClassOf(control);
                int childId = GetDlgCtrlID(control);
                if (childId == 0 || childId == -1 || GetDlgItem(parent, childId) != control) throw Refuse();
                var item = RadioObject(control);
                bool selected = CheckedRadio(item);
                if (wasSelected && !selected) throw Refuse();
                if (found.Current.ProcessId != pid || found.Current.ControlType != ControlType.RadioButton ||
                    !found.Current.IsEnabled || new IntPtr(found.Current.NativeWindowHandle) != control ||
                    !id.SequenceEqual(found.GetRuntimeId()) || !FormsRadio(control) ||
                    GetDlgCtrlID(control) != childId || GetDlgItem(parent, childId) != control) throw Refuse();
                VerifyChild(control, parent, name);
                CheckFocus();
                if (selected) return "AlreadySelected";
                MarkMutation();
                item.DoDefaultAction(0);
                return "WinForms.RadioButton.DefaultAction";
            }

            internal void ConfirmRadio(ObservedUiTarget observed)
            {
                CheckWindow();
                string mode; int seen;
                var current = ResolveUiTarget(observed, false, 6, 120, out mode, out seen);
                if (current.Current.ProcessId != pid || current.Current.ControlType != ControlType.RadioButton ||
                    !ReadRadio(current, null)) throw Uncertain();
                CheckWindow();
                observed.RadioSelected = true;
            }

            internal string Submit(AutomationElement found, bool edit, string text)
            {
                CheckWindow();
                int[] id = found.GetRuntimeId();
                int type = found.Current.ControlType.Id;
                if (id == null || id.Length == 0 || found.Current.ProcessId != pid ||
                    !found.Current.IsEnabled || type != (edit ? ControlType.Edit.Id : ControlType.Button.Id)) throw Refuse();
                object pattern;
                if (edit) {
                    if (text == null || text.IndexOf('\0') >= 0 || UiPassword(found) != false ||
                        !found.TryGetCurrentPattern(ValuePattern.Pattern, out pattern) ||
                        ((ValuePattern)pattern).Current.IsReadOnly) throw Refuse();
                } else if (!found.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) throw Refuse();
                IntPtr control = new IntPtr(found.Current.NativeWindowHandle);
                string name = control == IntPtr.Zero ? "" : ClassOf(control);
                if (!id.SequenceEqual(found.GetRuntimeId())) throw Refuse();
                if (IsolatedTest.Enabled && (control == IntPtr.Zero || Native.GetParent(control) != window ||
                    !name.StartsWith("WindowsForms10.", StringComparison.OrdinalIgnoreCase) ||
                    !StandardClass(name, edit ? "EDIT" : "BUTTON"))) throw Refuse();
                if (control != IntPtr.Zero && StandardClass(name, edit ? "EDIT" : "BUTTON"))
                    return NativeControl(control, name, edit, text);
                return Mta.Value.Run(delegate { return QuietPattern(id, type, edit, text); });
            }
        }

        static bool RequestBackgroundWrite(Dictionary<string, object> args, string action, bool hasTarget, IntPtr root)
        {
            object flag, value;
            if (action == "select" && ForegroundGuard.Enabled &&
                (!args.TryGetValue("backgroundOnly", out flag) || !(flag is bool) || !(bool)flag))
                throw NotDispatched("BACKGROUND_SCOPE", "Strict selection requires backgroundOnly. No input sent.");
            if (!args.TryGetValue("backgroundOnly", out flag)) return false;
            if (!(flag is bool)) throw NotDispatched("INVALID_ARGUMENT", "backgroundOnly must be boolean.");
            if (!(bool)flag) return false;
            bool radio = action == "select" && ForegroundGuard.Applies("uiaAct", args) && hasTarget &&
                !args.ContainsKey("value") && !args.ContainsKey("anchor") && !args.ContainsKey("selectionType");
            if ((action != "setValue" && action != "invoke" && !radio) || root == IntPtr.Zero ||
                GetB(args, "allowRebind", false) || !GetB(args, "requireUnique", true) || args.ContainsKey("index") ||
                (!hasTarget && (GetI(args, "hwnd", 0) == 0 || String.IsNullOrEmpty(GetS(args, "automationId", null)))) ||
                (action == "setValue" && (!args.TryGetValue("value", out value) || !(value is string))))
                throw NotDispatched("BACKGROUND_SCOPE", "Use an observed radio button for strict select, or an observed control or hwnd + exact id for setValue/invoke. No input sent.");
            return true;
        }

        static Dictionary<string, object> UiaAct(Dictionary<string, object> a)
        {
            string action = GetS(a, "action", "invoke");
            string token = GetS(a, "target", null);
            ObservedUiTarget observed = token == null ? null : GetUiTarget(token);
            if (observed != null && (GetS(a, "nameContains", null) != null || GetS(a, "automationId", null) != null || GetS(a, "role", null) != null || a.ContainsKey("index")))
                throw new Exception("TARGET_SELECTOR_CONFLICT: use target or selectors, not both; no action sent");
            IntPtr root = observed == null ? FindHwnd(a) : observed.Hwnd;
            if (observed != null && a.ContainsKey("hwnd") && FindHwnd(a) != root) throw new Exception("TARGET_STALE: target belongs to another window; no action sent");
            if (root != IntPtr.Zero) HostGuard(root, "uiaAct");
            BackgroundWrite background = null;
            if (RequestBackgroundWrite(a, action, observed != null, root)) {
                background = new BackgroundWrite(root);
                background.Prepare();
            }
            string name = GetS(a, "nameContains", null);
            string autoId = GetS(a, "automationId", null);
            string role = GetS(a, "role", null);
            int index = Math.Max(0, GetI(a, "index", 0));
            int depth = Math.Max(1, Math.Min(24, GetI(a, "depth", 6)));
            int maxNodes = Math.Max(20, Math.Min(1200, GetI(a, "maxNodes", 120)));
            bool rebind = GetB(a, "allowRebind", false);
            if (observed == null || rebind) ValidateUiQueryScope(root != IntPtr.Zero, true,
                !String.IsNullOrWhiteSpace(GetS(a, "anchor", null)), depth, maxNodes);
            UiReadBudget readBudget = NewUiBudget(a);
            bool unique = GetB(a, "requireUnique", !a.ContainsKey("index"));
            List<object> skipped = new List<object>();
            int seen = 0; bool truncated = false; string resolution = null;
            List<AutomationElement> matches;
            try {
                matches = observed == null ? FindUiMatchesBudgeted(UiQueryRoot(a, root, readBudget), name, autoId, role, depth, maxNodes,
                    unique ? 2 : index + 1, readBudget, out seen, out truncated) : new List<AutomationElement> {
                        ResolveUiTarget(observed, rebind, depth, maxNodes, out resolution, out seen, readBudget, a) };
            } catch (UiBudgetStop) {
                throw new Exception("INCOMPLETE_UIA_SEARCH: soft provider-read budget exhausted; no action sent. Observe a narrower point/anchor or refresh once; a synchronous COM call cannot be interrupted by this budget.");
            }
            truncated = truncated || readBudget.Truncated;
            if (!readBudget.Continue())
                throw new Exception("INCOMPLETE_UIA_SEARCH: provider-read budget exhausted; no action sent; use a narrower point/anchor");
            if (unique && matches.Count > 1)
                throw new Exception("AMBIGUOUS_UIA_TARGET: multiple controls match; no action sent. Query computer_uia, then specify hwnd and an exact id.");
            if (unique && truncated)
                throw new Exception("INCOMPLETE_UIA_SEARCH: uniqueness could not be verified; no action sent. Narrow the target window or query with greater depth.");
            AutomationElement found = matches.Count > index ? matches[index] : null;
            if (!unique) for (int i = 0; i < Math.Min(index, matches.Count); i++)
                try { skipped.Add(ElemDictBudgeted(matches[i], readBudget)); }
                catch (UiBudgetStop) { throw new Exception("INCOMPLETE_UIA_SEARCH: provider-read budget exhausted before action; no action sent"); } catch { }
            if (found == null)
                throw new Exception("uiaAct: no element matched (nameContains=" + (name ?? "-") +
                    ", automationId=" + (autoId ?? "-") + ", role=" + (role ?? "-") +
                    ", index=" + index + ") among " + seen + " elements");

            // A UIA mutation shares the same actual-action boundary and takeover checks.
            // Scoped selectors and observed targets still need a final process
            // guard; a host control is never driven through its automation pattern.
            int foundPid = 0;
            try { foundPid = found.Current.ProcessId; } catch { }
            HostGuardPid(foundPid, "uiaAct");
            Panic.Check("uiaAct");
            CheckHumanInput();

            if (background != null) {
                // Bind subsequent readback to the same process even if the HWND is reused.
                if (foundPid <= 0 || PidOf(root) != foundPid)
                    throw NotDispatched("BACKGROUND_SCOPE", "Control and window owner must match. No input sent.");
                if (observed == null && found.Current.AutomationId != autoId)
                    throw NotDispatched("BACKGROUND_SCOPE", "An exact AutomationId is required. No input sent.");
                try {
                    bool radio = action == "select";
                    string path = radio ? background.SelectRadio(found, observed) :
                        background.Submit(found, action == "setValue", GetS(a, "value", null));
                    EndActuationForReadback();
                    background.CheckFocus();
                    Thread.Sleep(Math.Max(0, Math.Min(GetI(a, "settleMs", 120), 2000)));
                    background.CheckFocus();
                    var receipt = Dict("action", action, "via", path, "scanned", seen,
                        "actionHwnd", root.ToInt64(), "actionPid", foundPid, "backgroundOnly", true,
                        "foreground", IsolatedTest.Enabled ? IsolatedTest.Evidence : "background-sampled",
                        "note", "Submitted once. Verify the effect by reading the same window. Do not replay.");
                    if (radio) {
                        background.ConfirmRadio(observed);
                        receipt["isSelected"] = true;
                        receipt["changed"] = path != "AlreadySelected";
                        receipt["note"] = path == "AlreadySelected" ? "Already selected. No input sent." :
                            "Selected once and verified. Do not replay.";
                    }
                    if (observed != null) receipt["resolution"] = Dict("target", token, "mode", resolution, "rebound", false);
                    return receipt;
                } catch (Exception ex) {
                    if (_operationDispatched && (ex.Data["code"] == null || (string)ex.Data["outcome"] == "not-dispatched"))
                        throw InputInterrupted("BACKGROUND_UNCONFIRMED", "Background action may have run. Read back only. Do not replay.");
                    if (!_operationDispatched && ex.Data["code"] == null)
                        throw NotDispatched("BACKGROUND_UNAVAILABLE", "The control could not be verified (" + ex.GetType().Name + "). Stop. No input sent.");
                    throw;
                }
            }

            object pat = null;
            string via = null;
            TextPatternRange selectedRange = null;
            string selectedType = "select";
            bool beforeHorizontalEnabled = false, beforeVerticalEnabled = false;
            object beforeViewId = null;
            double beforeScrollPercent = 0;
            switch (action)
            {
                case "invoke":
                    if (found.TryGetCurrentPattern(InvokePattern.Pattern, out pat)) { MarkMutation(); ((InvokePattern)pat).Invoke(); via = "InvokePattern"; }
                    break;
                case "select":
                    if (found.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pat)) { MarkMutation(); ((SelectionItemPattern)pat).Select(); via = "SelectionItemPattern"; }
                    break;
                case "addToSelection":
                case "removeFromSelection":
                    if (found.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pat)) {
                        var item = (SelectionItemPattern)pat;
                        MarkMutation();
                        if (action == "addToSelection") item.AddToSelection(); else item.RemoveFromSelection();
                        via = "SelectionItemPattern." + action;
                    }
                    break;
                case "selectText":
                    if (UiPassword(found) != false) throw new Exception("selectText is unavailable on protected or unknown controls");
                    if (found.TryGetCurrentPattern(TextPattern.Pattern, out pat)) {
                        string selectionType = GetS(a, "selectionType", "select");
                        if (selectionType != "select" && selectionType != "cursor_before" && selectionType != "cursor_after")
                            throw new Exception("INVALID_ARGUMENT: selectionType must be select, cursor_before or cursor_after; no action sent");
                        var match = SelectExactText((TextPattern)pat, GetS(a, "value", ""), GetS(a, "prefix", "") ?? "", GetS(a, "suffix", "") ?? "");
                        // Fold the SAME range: cursor_before collapses its end onto its start,
                        // cursor_after collapses its start onto its end. Both are endpoint moves on
                        // the one matched range, never a second search.
                        if (selectionType == "cursor_before")
                            match.MoveEndpointByRange(TextPatternRangeEndpoint.End, match, TextPatternRangeEndpoint.Start);
                        else if (selectionType == "cursor_after")
                            match.MoveEndpointByRange(TextPatternRangeEndpoint.Start, match, TextPatternRangeEndpoint.End);
                        // EXACTLY ONE commit per request: the range is fully decided above, so this
                        // is the only Select() a caller's SelectionChanged handler can observe.
                        MarkMutation();
                        match.Select();
                        selectedRange = match;
                        selectedType = selectionType;
                        via = "TextPattern.Select";
                    }
                    break;
                case "expand":
                    if (found.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pat)) { MarkMutation(); ((ExpandCollapsePattern)pat).Expand(); via = "ExpandCollapsePattern.Expand"; }
                    break;
                case "collapse":
                    if (found.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pat)) { MarkMutation(); ((ExpandCollapsePattern)pat).Collapse(); via = "ExpandCollapsePattern.Collapse"; }
                    break;
                case "toggle":
                    if (found.TryGetCurrentPattern(TogglePattern.Pattern, out pat)) { MarkMutation(); ((TogglePattern)pat).Toggle(); via = "TogglePattern"; }
                    break;
                case "setValue":
                    {
                        if (UiPassword(found) != false) throw new Exception("setValue is unavailable on protected or unknown controls");
                        string val = GetS(a, "value", "");
                        if (found.TryGetCurrentPattern(ValuePattern.Pattern, out pat)) { MarkMutation(); ((ValuePattern)pat).SetValue(val); via = "ValuePattern"; }
                        else if (found.TryGetCurrentPattern(RangeValuePattern.Pattern, out pat)) {
                            var range = (RangeValuePattern)pat;
                            double number;
                            if (!Double.TryParse(val, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out number) ||
                                Double.IsNaN(number) || Double.IsInfinity(number) || number < range.Current.Minimum || number > range.Current.Maximum)
                                throw new Exception("RANGE_VALUE_INVALID: supply a finite value within the control's range");
                            if (range.Current.IsReadOnly) throw new Exception("RANGE_VALUE_READ_ONLY");
                            MarkMutation(); range.SetValue(number); via = "RangeValuePattern";
                        }
                        break;
                    }
                case "setCurrentView":
                    {
                        // Validate the view id against what the provider actually reports BEFORE
                        // touching it: an unsupported id must not be attempted at all.
                        string viewText = GetS(a, "value", "");
                        int viewId;
                        if (!Int32.TryParse(viewText, System.Globalization.NumberStyles.Integer,
                                System.Globalization.CultureInfo.InvariantCulture, out viewId))
                            throw new Exception("INVALID_ARGUMENT: setCurrentView needs a numeric viewId in value; no action sent");
                        if (found.TryGetCurrentPattern(MultipleViewPattern.Pattern, out pat)) {
                            var multiple = (MultipleViewPattern)pat;
                            int[] supported = multiple.Current.GetSupportedViews() ?? new int[0];
                            if (Array.IndexOf(supported, viewId) < 0)
                                throw new Exception("VIEW_ID_UNSUPPORTED: this control supports " +
                                    String.Join(",", supported.Select(n => n.ToString())) + "; no action sent");
                            beforeViewId = multiple.Current.CurrentView;
                            MarkMutation();
                            multiple.SetCurrentView(viewId);
                            via = "MultipleViewPattern.SetCurrentView";
                        }
                        break;
                    }
                case "setScrollPercent":
                    {
                        // Each axis is independent: missing or -1 means "leave this axis unchanged",
                        // exactly like ScrollPattern.NoScroll. 0..100 is the only legal range.
                        // The PUBLIC contract is the two axis parameters; there is no undocumented
                        // fallback from `value` to the horizontal axis.
                        object rawH, rawV;
                        string horizontalText = a.TryGetValue("horizontalPercent", out rawH) ? Convert.ToString(rawH, System.Globalization.CultureInfo.InvariantCulture) : null;
                        string verticalText = a.TryGetValue("verticalPercent", out rawV) ? Convert.ToString(rawV, System.Globalization.CultureInfo.InvariantCulture) : null;
                        if (horizontalText == null && verticalText == null)
                            throw new Exception("INVALID_ARGUMENT: setScrollPercent needs horizontalPercent and/or verticalPercent (0-100, or -1 to leave an axis unchanged); no action sent");
                        double horizontal, vertical;
                        if (!TryScrollPercent(horizontalText, out horizontal))
                            throw new Exception("INVALID_ARGUMENT: horizontalPercent must be 0-100 or -1; no action sent");
                        if (!TryScrollPercent(verticalText, out vertical))
                            throw new Exception("INVALID_ARGUMENT: verticalPercent must be 0-100 or -1; no action sent");
                        if (found.TryGetCurrentPattern(ScrollPattern.Pattern, out pat)) {
                            var scroll = (ScrollPattern)pat;
                            bool wantsHorizontal = horizontal != ScrollPattern.NoScroll;
                            bool wantsVertical = vertical != ScrollPattern.NoScroll;
                            if (wantsHorizontal && !scroll.Current.HorizontallyScrollable)
                                throw new Exception("SCROLL_AXIS_UNAVAILABLE: this control cannot scroll horizontally; no action sent");
                            if (wantsVertical && !scroll.Current.VerticallyScrollable)
                                throw new Exception("SCROLL_AXIS_UNAVAILABLE: this control cannot scroll vertically; no action sent");
                            beforeHorizontalEnabled = scroll.Current.HorizontallyScrollable;
                            beforeVerticalEnabled = scroll.Current.VerticallyScrollable;
                            beforeScrollPercent = scroll.Current.VerticalScrollPercent;
                            MarkMutation();
                            scroll.SetScrollPercent(horizontal, vertical);
                            via = "ScrollPattern.SetScrollPercent";
                        }
                        break;
                    }
                case "realize":
                    {
                        // VirtualizedItem.Realize can invalidate the element it was called on, so the
                        // receipt says so and callers must re-observe instead of replaying.
                        if (found.TryGetCurrentPattern(VirtualizedItemPattern.Pattern, out pat)) {
                            MarkMutation();
                            ((VirtualizedItemPattern)pat).Realize();
                            via = "VirtualizedItemPattern.Realize";
                        }
                        break;
                    }
                case "focus":
                    MarkMutation(); found.SetFocus(); via = "SetFocus"; break;
                case "scrollIntoView":
                    if (found.TryGetCurrentPattern(ScrollItemPattern.Pattern, out pat)) { MarkMutation(); ((ScrollItemPattern)pat).ScrollIntoView(); via = "ScrollItemPattern"; }
                    break;
                case "scroll":
                    if (found.TryGetCurrentPattern(ScrollPattern.Pattern, out pat)) {
                        var scroll = (ScrollPattern)pat;
                        string direction = GetS(a, "value", "");
                        bool horizontal = direction == "left" || direction == "right";
                        if (!horizontal && direction != "up" && direction != "down") throw new Exception("scroll value must be up, down, left or right");
                        if (horizontal ? !scroll.Current.HorizontallyScrollable : !scroll.Current.VerticallyScrollable)
                            throw new Exception("SCROLL_AXIS_UNAVAILABLE: select a scrollable container for this axis");
                        var amount = direction == "up" || direction == "left" ? ScrollAmount.LargeDecrement : ScrollAmount.LargeIncrement;
                        beforeScrollPercent = horizontal ? scroll.Current.HorizontalScrollPercent : scroll.Current.VerticalScrollPercent;
                        MarkMutation(); scroll.Scroll(horizontal ? amount : ScrollAmount.NoAmount, horizontal ? ScrollAmount.NoAmount : amount);
                        via = "ScrollPattern";
                    }
                    break;
                default:
                    throw new Exception("action must be invoke|select|addToSelection|removeFromSelection|selectText|expand|collapse|toggle|setValue|focus|scrollIntoView|scroll|setScrollPercent|realize|setCurrentView");
            }
            EndActuationForReadback();
            if (via == null)
                throw new Exception("element does not support '" + action + "': " + ElemDict(found)["name"]);

            Thread.Sleep(GetI(a, "settleMs", 120));
            Dictionary<string, object> res = Dict("action", action, "via", via, "scanned", seen);
            // Realize is the one action that can invalidate the element it was called on, so the
            // element is described LAST and only if it still answers; a dead element is reported as
            // such instead of failing the whole (already successful) action.
            if (via == "VirtualizedItemPattern.Realize") {
                res["realized"] = true;
                res["reobserveRequired"] = true;
                res["element"] = SafeElemDict(found, res);
                res["note"] = "Realize can invalidate this element; query again before another action on it";
            } else {
                res["element"] = ElemDict(found);
            }
            try {
                if (via == "ScrollPattern") {
                    var scroll = ((ScrollPattern)pat).Current;
                    string direction = GetS(a, "value", "");
                    res["beforePercent"] = beforeScrollPercent;
                    res["afterPercent"] = direction == "left" || direction == "right" ? scroll.HorizontalScrollPercent : scroll.VerticalScrollPercent;
                } else if (via == "ScrollPattern.SetScrollPercent") {
                    // Both axes are reported, and a "-1 / unchanged" axis is reported as exactly that
                    // so a caller can prove the other axis was not disturbed.
                    var scroll = ((ScrollPattern)pat).Current;
                    res["horizontalPercent"] = scroll.HorizontalScrollPercent;
                    res["verticalPercent"] = scroll.VerticalScrollPercent;
                    res["horizontalScrollable"] = scroll.HorizontallyScrollable;
                    res["verticalScrollable"] = scroll.VerticallyScrollable;
                    res["beforePercent"] = beforeScrollPercent;
                    res["afterPercent"] = scroll.VerticalScrollPercent;
                    res["beforeHorizontalScrollable"] = beforeHorizontalEnabled;
                    res["beforeVerticalScrollable"] = beforeVerticalEnabled;
                } else if (via == "MultipleViewPattern.SetCurrentView") {
                    var multiple = (MultipleViewPattern)pat;
                    res["currentView"] = multiple.Current.CurrentView;
                    res["beforeView"] = beforeViewId;
                    res["supportedViews"] = multiple.Current.GetSupportedViews();
                    res["viewChanged"] = !Equals(beforeViewId, multiple.Current.CurrentView);
                } else if (via == "VirtualizedItemPattern.Realize") {
                    // Already described above (realized / reobserveRequired / element-or-unavailable).
                } else if (selectedRange != null) {
                    var selected = ((TextPattern)pat).GetSelection();
                    res["selectionType"] = selectedType;
                    // Endpoint proof WITHOUT trusting a bounded text length: ask the control's own
                    // held range how it compares to the range we selected. That comparison is the
                    // real UIA answer and needs no offsets at all.
                    if (selected.Length == 1) {
                        TextPatternRange held = selected[0];
                        // Old-contract semantics: verified means the control HOLDS EXACTLY the range we
                        // asked for. It starts false and only becomes true after the comparisons
                        // really succeeded — a provider that accepts Select() but keeps a different
                        // range must not read as verified.
                        res["selectionVerified"] = false;
                        bool startMatches = false, endMatches = false, collapsed = false;
                        try {
                            startMatches = held.CompareEndpoints(TextPatternRangeEndpoint.Start, selectedRange, TextPatternRangeEndpoint.Start) == 0;
                            endMatches = held.CompareEndpoints(TextPatternRangeEndpoint.End, selectedRange, TextPatternRangeEndpoint.End) == 0;
                            collapsed = held.CompareEndpoints(TextPatternRangeEndpoint.Start, held, TextPatternRangeEndpoint.End) == 0;
                            res["startMatches"] = startMatches;
                            res["endMatches"] = endMatches;
                            res["collapsed"] = collapsed;
                            bool foldRequested = selectedType == "cursor_before" || selectedType == "cursor_after";
                            res["selectionVerified"] = startMatches && endMatches && (!foldRequested || collapsed);
                        } catch (Exception comparisonError) {
                            // Unverifiable is NOT verified: say so instead of claiming the old contract.
                            res["selectionVerified"] = false;
                            res["compareUnavailable"] = comparisonError.GetType().Name;
                        }
                        // No document-wide text read here: the absolute offsets are the fixture's own
                        // business, and a 1 MiB prefix read has no place in a default action.
                    } else res["selectionVerified"] = false;
                } else if (via == "RangeValuePattern") res["rangeValue"] = ((RangeValuePattern)pat).Current.Value;
                else if (action == "addToSelection" || action == "removeFromSelection")
                    res["isSelected"] = ((SelectionItemPattern)pat).Current.IsSelected;
            } catch (InvalidOperationException) { res["readbackUnavailable"] = true; }
              catch (System.Runtime.InteropServices.COMException) { res["readbackUnavailable"] = true; }
            if (observed != null) res["resolution"] = Dict("target", token, "mode", resolution, "rebound", resolution != "runtime-id");
            if (skipped.Count > 0) res["skippedEarlierMatches"] = skipped;
            return res;
        }

        /// **The agent ends the session by itself** — the programmatic twin of Ctrl+Alt+Q.
        ///
        /// It exists because the ask protocol hands the decision back to the agent ("if you cannot
        /// proceed, stop like Ctrl+Alt+Q") and until now there was no way to SAY Q. Semantics are
        /// exactly the human's key: the EXITED latch is persisted, the border and every monitor go
        /// silent, and the plugin cancels the turn. That is NOT a brake — a brake is temporary and
        /// Ctrl+Alt+R clears it; this is final until an agent drives this machine again.
        ///
        /// Reachable while stopped (see CheckOp) on purpose: after an ask the agent IS stopped, and
        /// that is precisely when it must be able to answer "I cannot proceed".
        static Dictionary<string, object> ExitOp(Dictionary<string, object> a)
        {
            string why = GetS(a, "why", "could not proceed");
            Panic.Exit("the agent ended the session on its own: " + why, "agent",
                       "requested by the agent (this is NOT a human key press)");
            return Dict("exited", true, "why", why,
                "note", "The session is over: no border, no monitors, and the plugin cancels this " +
                        "turn. It re-opens only when an agent drives this machine again.");
        }

        // >>>BEGIN-ASK-OPS<<<
        /// **The agent stops the machine to ask ONE question** (human spec 2026-09-12; merged with
        /// the client-UI answer path 2026-09-14 — merge-design.md §1, §2.1).
        ///
        /// Only for the rare case where the agent is genuinely blocked on a decision it must not
        /// make alone. It is a brake the human did not raise, so it is built to be impossible to
        /// confuse with one they did: RED but breathing at twice the cyan rate, and the session
        /// title says plainly where the answer is given.
        ///
        /// **THERE IS NO CLOCK HERE AND NO WAIT.** This op ENGAGES the brake and RETURNS, in well
        /// under a second; the waiting happens on the plugin side, on the client-UI card, with no
        /// countdown at all. The old body held the worker's single-threaded op loop for the whole
        /// 60 s window, which is why a second op written to stdin was never answered while a
        /// question was open (verify4 §3.B) and why a caller-side timeout could kill the worker
        /// while it still held the brake — the leak this merge removes. A loop or a clock read in
        /// this method re-creates both, which is what guard G1 asserts against.
        ///
        /// `timeoutMs` is still ACCEPTED and IGNORED, so an older caller's argument cannot make the
        /// op throw; the reply no longer contains a `timeoutMs` field (G6: the old reply returned
        /// `"timeoutMs", 0` to the model while the doc comment promised it waited that long).
        static Dictionary<string, object> BeginAskOp(Dictionary<string, object> a)
        {
            string q = GetS(a, "question", "");
            if (q == null || q.Trim().Length == 0) throw new Exception("question required");

            Panic.EngageAsk(q);            // STOP file + fast-breathing red + notify("ask")
            if (!Panic.Engaged)
                throw new Exception("NO-CYCLE: an ask belongs to a LIVE computer-use cycle and there " +
                    "is none right now (or another stop owns the machine). Nothing was displayed, " +
                    "nothing was stopped, and the human was not disturbed.");
            int askId = Panic.AskId;       // THIS ask owns the window: every ending must present this id

            IntPtr host = HostMainWindow();
            bool raised = false, caret = false;
            if (host != IntPtr.Zero)
            {
                // RESTORE FIRST, THEN RAISE, THEN VERIFY (desktop finding, 2026-09-13). SetForegroundWindow
                // on a MINIMIZED window does nothing, so an ask in that state was raised at nobody and
                // the caret was never placed — the design ("切出 DSH 提问，光标落在输入框") silently did
                // not happen. And a "raised" flag set because we CALLED the API is worthless: the
                // window is asked whether it is really up and in front, and the answer is reported.
                bool wasIconic = false;
                try { wasIconic = Native.IsIconic(host); } catch { }
                if (wasIconic)
                {
                    try { Native.ShowWindow(host, Native.SW_RESTORE); } catch { }
                    Thread.Sleep(180);          // the restore animation/placement needs a beat
                }
                try { Native.SetForegroundWindow(host); } catch { }
                Thread.Sleep(260);              // Electron needs a beat before its tree answers
                IntPtr fg = IntPtr.Zero; bool pidMatch = false;
                try
                {
                    fg = Native.GetForegroundWindow();
                    uint fgPid = 0, hostPid = 0;
                    Native.GetWindowThreadProcessId(fg, out fgPid);
                    Native.GetWindowThreadProcessId(host, out hostPid);
                    pidMatch = fgPid != 0 && fgPid == hostPid;
                }
                catch { }
                try { raised = !Native.IsIconic(host) && (fg == host || pidMatch); } catch { raised = false; }
                // The caret may only be claimed from a window that is REALLY in front: searching a
                // background window's UIA tree would happily find a composer nobody can see (and
                // FocusHostComposer does not check the foreground itself).
                if (raised) caret = FocusHostComposer(host);
                else CaretDiag = "window not raised (wasIconic=" + (wasIconic ? "1" : "0") +
                    " fgMatchesHostPid=" + (pidMatch ? "1" : "0") + " fg=0x" + fg.ToInt64().ToString("X") +
                    " host=0x" + host.ToInt64().ToString("X") +
                    ") — the composer was NOT searched: a textbox found in a background window is not focus";
            }

            // THE REPLY REPORTS WHAT *THIS* CALL DID, never a state the worker no longer judges
            // (native finding, 2026-09-13, kept through the merge): `engaged` is verified above, and
            // `stopped` is the measured fact that a brake is now on disk and every process obeys it.
            // The ENDING is not reported here — it arrives through `endAsk`, from the plugin's
            // `finally`, which is the only place any ending is allowed to finish.
            return Dict(
                "askId", askId,
                "engaged", true,
                "question", q,
                "hostRaised", raised,
                "caretPlaced", caret,
                "caretDiag", CaretDiag,
                "stopped", Panic.Stopped,
                "note", "The brake is ENGAGED and this op returned immediately: the machine is " +
                        "stopped, the border breathes red, and the question is on the client-UI card. " +
                        "The answer comes from that card — there is no countdown and nothing to wait " +
                        "for here.");
        }

        /// **The question is over: release the brake (or keep it, because the human said so).**
        ///
        /// The plugin calls this from the `finally` of the one `try` that contains `beginAsk`, so
        /// EVERY ending goes through it: the answered card, the dismissed card, an aborted turn, the
        /// tool deadline, and the answer channel throwing. It is issued with `killOnTimeout: false`,
        /// because killing the worker here would be an ending with no release — the one thing this
        /// whole design exists to remove.
        ///
        /// `keepPause` is the HUMAN's decision under D3 (the card offers ①让你停 / ②放你走), not a
        /// derivation from `via`: `via` is an audit label and decides nothing.
        static Dictionary<string, object> EndAskOp(Dictionary<string, object> a)
        {
            int askId = GetI(a, "askId", -1);
            string via = GetS(a, "via", "ok");
            bool keepPause = GetB(a, "keepPause", false);
            Panic.EndAsk(askId, keepPause, via);
            // READ THE STATE AFTER THE ENDING, never a derivation from what we asked for (native
            // finding, 2026-09-13): a release that refused — because the brake changed hands, or the
            // file would not come off disk — leaves the machine STOPPED, and a reply of "released"
            // would be a lie the agent then acts on. `released` means the STOP FILE IS GONE; callers
            // read `stopped`/`exited` for state and never infer it from `released`.
            bool exists = false;
            try { exists = File.Exists(Panic.StopFilePath); } catch { exists = false; }
            bool stopped = Panic.Stopped;
            string reason = Panic.Exited ? "exited"
                : (keepPause && stopped && exists) ? "kept-pause"
                : (!exists && !stopped) ? "released"
                : "stop-locked";
            return Dict(
                "released", !exists,
                "reason", reason,
                "stopped", stopped,
                "exited", Panic.Exited,
                "cycleLit", Panic.CycleLit,
                "releaseNote", exists
                    ? "the STOP file is still on disk: the brake stands and only the human's Ctrl+Alt+R " +
                      "or the orphan sweep can clear it (the audit log names which branch ran)"
                    : "the STOP file is verified gone");
        }
        // >>>END-ASK-OPS<<<

        static Dictionary<string, object> UiaFromPoint(Dictionary<string, object> a)
        {
            int x = GetI(a, "x", int.MinValue), y = GetI(a, "y", int.MinValue);
            if (x == int.MinValue) throw new Exception("x,y required");
            // The hit test IS the ground-truth probe: which window owns the pixel, which element
            // the app thinks is there, and who would receive a keystroke right now.
            Dictionary<string, object> p = ProbePoint(x, y);
            try
            {
                object el;
                if (p.TryGetValue("element", out el) && el is Dictionary<string, object>)
                {
                    object anc;
                    if (((Dictionary<string, object>)el).TryGetValue("ancestors", out anc)) p["ancestors"] = anc;
                }
            }
            catch { }
            if (!p.ContainsKey("element")) p["element"] = null;
            if (!p.ContainsKey("ancestors")) p["ancestors"] = new List<object>();
            return p;
        }

        static Dictionary<string, object> UiaFocused()
        {
            AutomationElement e = AutomationElement.FocusedElement;
            if (e == null) return Dict("element", null);
            return Dict("element", ElemDict(e));
        }

        // ---------- wait ----------
        static string WinSig()
        {
            IntPtr fg = Native.GetForegroundWindow();
            StringBuilder sb = new StringBuilder(512); Native.GetWindowText(fg, sb, 512);
            string focused = "";
            try
            {
                AutomationElement f = AutomationElement.FocusedElement;
                string ct = "";
                if (f.Current.ControlType != null) ct = f.Current.ControlType.ProgrammaticName;
                focused = (f.Current.Name ?? "") + "|" + ct;
            }
            catch { }
            return fg.ToString() + "|" + sb.ToString() + "|" + focused;
        }

        static Dictionary<string, object> WaitForIdle(Dictionary<string, object> a)
        {
            int timeoutMs = Math.Max(100, GetI(a, "timeoutMs", 5000));
            int stableMs = Math.Max(100, GetI(a, "stableMs", 350));
            int pollMs = Math.Max(50, GetI(a, "pollMs", 120));
            string lastSig = WinSig();
            Stopwatch since = Stopwatch.StartNew();
            Stopwatch stable = Stopwatch.StartNew();
            while (since.ElapsedMilliseconds < timeoutMs)
            {
                Thread.Sleep(pollMs);
                string sig = WinSig();
                if (sig == lastSig)
                {
                    if (stable.ElapsedMilliseconds >= stableMs)
                        return Dict("idle", true, "waitedMs", since.ElapsedMilliseconds);
                }
                else { lastSig = sig; stable.Restart(); }
            }
            return Dict("idle", false, "waitedMs", since.ElapsedMilliseconds, "timeout", true);
        }

        // ---------- helpers ----------
        static void FailsafeCheck(Dictionary<string, object> a)
        {
            // Compatibility entry point: no coordinate/frequency/quietMs override can
            // disable the event-driven handoff. Plain Esc and the screen corner are ordinary UI.
            CheckHumanInput();
            lastCaptureKey = null; lastCaptureSample = null;
            Panic.AgentActed();
        }

        public static Dictionary<string, object> Dict(params object[] kv)
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            for (int i = 0; i + 1 < kv.Length; i += 2) d[(string)kv[i]] = kv[i + 1];
            return d;
        }
        static int GetI(Dictionary<string, object> d, string k, int def)
        {
            object v;
            // `v != null` IS LOAD-BEARING (screenshot bug, 2026-09-15). Convert.ToInt32(null) returns
            // 0, NOT the default — so an argument the caller left unset arrived as JSON null and became
            // the coordinate ZERO, not "use the default region". The plugin serialises an undefined
            // option as `"x":null`, so EVERY plain screenshot asked for the region (0,0,…) and the
            // default full-virtual-screen path was unreachable: `computer_shot` failed with "region
            // outside virtual desktop" while the same op with the keys ABSENT succeeded (measured:
            // null -> FAIL, absent -> ok 121,545 bytes). GetS below always had this guard; GetI did not.
            try { if (d.TryGetValue(k, out v) && v != null) return Convert.ToInt32(v); } catch { }
            return def;
        }
        static string GetS(Dictionary<string, object> d, string k, string def)
        {
            object v;
            try { if (d.TryGetValue(k, out v) && v != null) return v.ToString(); } catch { }
            return def;
        }
        static bool GetB(Dictionary<string, object> d, string k, bool def)
        {
            object v;
            try { if (d.TryGetValue(k, out v)) return Convert.ToBoolean(v); } catch { }
            return def;
        }
        static double GetD(Dictionary<string, object> d, string k, double def)
        {
            object v;
            try { if (d.TryGetValue(k, out v)) return Convert.ToDouble(v); } catch { }
            return def;
        }
        static Dictionary<string, object> PtDict(int x, int y) { return Dict("x", x, "y", y); }
        static Dictionary<string, object> Ok(object data)
        {
            Dictionary<string, object> r = Dict("ok", true);
            if (data != null) r["data"] = data;
            return r;
        }
        static Exception NotDispatched(string code, string message)
        {
            var error = new Exception(message);
            error.Data["code"] = code;
            error.Data["outcome"] = "not-dispatched";
            return error;
        }
        static Dictionary<string, object> Err(Exception error)
        {
            var result = Err(error.Message);
            if (error.Data["glowHealth"] != null) result["glowHealth"] = error.Data["glowHealth"];
            foreach (string key in new string[] { "dragStarted", "expectedCursor", "actualCursor", "cursorCheck" })
                if (error.Data.Contains(key)) result[key] = error.Data[key];
            if (error.Data["code"] != null)
            {
                result["code"] = (string)error.Data["code"];
                result["outcome"] = error.Data["outcome"] ?? "unknown";
            }
            foreach (string key in new string[] { "keyCleanup", "clipboardRestore" })
                if (error.Data[key] != null)
                {
                    result[key] = error.Data[key];
                    result["error"] = (string)result["error"] + "; " + key + "=" + error.Data[key];
                }
            return result;
        }
        static Dictionary<string, object> Err(string msg) { return Dict("ok", false, "error", msg); }
        static void WriteLine(string s) { lock (OutLock) { Console.Out.WriteLine(s); Console.Out.Flush(); } }
    }
}

// Integrated verbatim into worker.cs by the native worker build. Tests compile this
// production class without starting hooks, overlays or desktop input.
namespace DshComputerUse.Worker
{
    public sealed class DesktopOwnershipLease : System.IDisposable
    {
        readonly object sync = new object();
        readonly string path;
        System.IO.FileStream stream;
        public DesktopOwnershipLease(string file) { path = file; }
        public bool Owned { get { lock (sync) { return stream != null; } } }
        public static string DefaultPath()
        {
            string isolated = System.Environment.GetEnvironmentVariable("DSH_COMPUTER_USE_OWNER_FILE");
            if (!string.IsNullOrEmpty(isolated)) return isolated;
            return System.IO.Path.Combine(System.Environment.GetFolderPath(System.Environment.SpecialFolder.LocalApplicationData),
                "dsh-computer-use", "desktop-" + System.Diagnostics.Process.GetCurrentProcess().SessionId + ".owner");
        }
        public bool TryAcquire(string owner, out string occupiedBy)
        {
            lock (sync)
            {
                occupiedBy = "";
                if (stream != null) return true;
                System.IO.Directory.CreateDirectory(System.IO.Path.GetDirectoryName(System.IO.Path.GetFullPath(path)));
                System.IO.FileStream opened;
                try
                {
                    // A persistent handle is the lock. Never delete the pathname, use a
                    // timer, or steal based on PID: Windows releases it when the process dies.
                    opened = new System.IO.FileStream(path, System.IO.FileMode.OpenOrCreate,
                        System.IO.FileAccess.ReadWrite, System.IO.FileShare.Read);
                }
                catch (System.IO.IOException error)
                {
                    int code = System.Runtime.InteropServices.Marshal.GetHRForException(error) & 0xFFFF;
                    if (code != 32 && code != 33) throw;
                    occupiedBy = ReadOwner();
                    return false;
                }
                try
                {
                    byte[] record = System.Text.Encoding.UTF8.GetBytes("pid=" + System.Diagnostics.Process.GetCurrentProcess().Id +
                        "\nowner=" + (owner ?? "worker").Replace("\r", " ").Replace("\n", " ") + "\n");
                    opened.SetLength(0); opened.Write(record, 0, record.Length); opened.Flush();
                    stream = opened;
                    return true;
                }
                catch { opened.Dispose(); throw; }
            }
        }
        string ReadOwner()
        {
            try
            {
                using (var input = new System.IO.FileStream(path, System.IO.FileMode.Open,
                    System.IO.FileAccess.Read, System.IO.FileShare.ReadWrite))
                using (var reader = new System.IO.StreamReader(input))
                {
                    char[] buffer = new char[512];
                    return new string(buffer, 0, reader.Read(buffer, 0, buffer.Length)).Trim();
                }
            }
            catch { return "another live computer-use worker"; }
        }
        public void Dispose()
        {
            lock (sync)
            {
                if (stream == null) return;
                stream.Dispose(); stream = null;
            }
        }
    }
}

namespace DshComputerUse.Worker
{
    /// A small, capture-excluded visual replacement at the native pointer hotspot.
    /// Native cursor resources remain intact for hit evidence and screenshot burn-in.
    /// Update/Hide/Dispose are called only by Glow's window-owning render thread.
    public static class AgentPointer
    {
        const int LogicalWidth = KitePointerPainter.LogicalWidth, LogicalHeight = KitePointerPainter.LogicalHeight;
        const int WS_POPUP = unchecked((int)0x80000000), WS_DISABLED = 0x08000000;
        const int CompanionStyle = 0x00080000 | 0x00000020 | 0x00000080 | 0x08000000 | 0x00000008;
        [StructLayout(LayoutKind.Sequential)] struct Pt { public int X, Y; }
        [StructLayout(LayoutKind.Sequential)] struct Sz { public int X, Y; }
        [StructLayout(LayoutKind.Sequential)] struct Rc { public int Left, Top, Right, Bottom; }
        [StructLayout(LayoutKind.Sequential)] struct MonitorInfo { public uint Size; public Rc Monitor, Work; public uint Flags; }
        [StructLayout(LayoutKind.Sequential)] struct CursorInfo { public uint Size, Flags; public IntPtr Cursor; public Pt Position; }
        [StructLayout(LayoutKind.Sequential, Pack = 1)] struct Blend { public byte Op, Flags, Alpha, Format; }
        [StructLayout(LayoutKind.Sequential)] struct BitmapHeader
        {
            public uint Size; public int Width, Height; public ushort Planes, BitCount;
            public uint Compression, SizeImage; public int XPelsPerMeter, YPelsPerMeter;
            public uint ClrUsed, ClrImportant;
        }
        [StructLayout(LayoutKind.Sequential)] struct BitmapInfo { public BitmapHeader Header; public uint Color; }
        [StructLayout(LayoutKind.Sequential)] struct Msg
        {
            public IntPtr Hwnd; public uint Message; public UIntPtr WParam;
            public IntPtr LParam; public uint Time; public Pt Point; public uint Private;
        }
        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern IntPtr CreateWindowEx(int ex, string cls, string title, int style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
        [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr hwnd);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int command);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
        [DllImport("user32.dll", SetLastError = true)] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
        [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CursorInfo info);
        [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(Pt point, uint flags);
        [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);
        [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr monitor, int kind, out uint x, out uint y);
        [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr hwnd, uint affinity);
        [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr hwnd);
        [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool PeekMessage(out Msg msg, IntPtr hwnd, uint min, uint max, uint remove);
        [DllImport("user32.dll")] static extern bool ValidateRect(IntPtr hwnd, IntPtr rect);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr DispatchMessage(ref Msg msg);
        [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
        [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
        [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr value);
        [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr value);
        [DllImport("gdi32.dll")] static extern IntPtr CreateDIBSection(IntPtr dc, ref BitmapInfo info, uint use, out IntPtr bits, IntPtr section, uint offset);
        [DllImport("user32.dll", SetLastError = true)] static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr dc, ref Pt dest, ref Sz size, IntPtr source, ref Pt origin, int key, ref Blend blend, int flags);

        static IntPtr window, screenDc, memoryDc, dib, oldBitmap, pixels, monitor;
        static int width, height, lastX = int.MinValue, lastY = int.MinValue, lastFrame = -1;
        static bool visible, failed, lastHolding;
        static string lastShape;
        static float scale = 1;
        static Rc monitorBounds;
        static byte[] copy;
        public static string Fault { get; private set; }

        // Only a protected hold animates. Sixteen brightness steps over 2.5 seconds
        // avoid a repaint on every Glow tick; active input has a static bitmap.
        public static int AnimationFrame(bool holding, int tick)
        {
            return KitePointerPainter.AnimationFrame(holding, tick);
        }

        public static void Update(bool show, bool holding)
        {
            if (!show || failed) { Hide(); return; }
            try
            {
                CursorInfo cursor = new CursorInfo(); cursor.Size = (uint)Marshal.SizeOf(typeof(CursorInfo));
                // Follow native cursor visibility, including text-entry apps which hide it.
                if (!GetCursorInfo(ref cursor) || (cursor.Flags & 1) == 0) { Hide(); return; }
                IntPtr nextMonitor = MonitorFromPoint(cursor.Position, 2);
                if (nextMonitor != monitor || window == IntPtr.Zero)
                {
                    MonitorInfo info = new MonitorInfo(); info.Size = (uint)Marshal.SizeOf(typeof(MonitorInfo));
                    if (!GetMonitorInfo(nextMonitor, ref info)) { Hide(); return; }
                    monitorBounds = info.Monitor; monitor = nextMonitor;
                    uint dpiX = 96, dpiY = 96;
                    try { if (GetDpiForMonitor(monitor, 0, out dpiX, out dpiY) != 0) dpiX = 96; }
                    catch (EntryPointNotFoundException) { dpiX = 96; }
                    catch (DllNotFoundException) { dpiX = 96; }
                    scale = Math.Max(1.0f, Math.Min(4.0f, dpiX / 96.0f));
                    EnsureSurface((int)Math.Ceiling(LogicalWidth * scale), (int)Math.Ceiling(LogicalHeight * scale));
                    lastFrame = -1;
                }
                // The drawn tip IS the native click point. Never flip or clamp the
                // surface near an edge: that would lie about the actual hotspot.
                System.Drawing.Point hotspot = KitePointerPainter.Hotspot(scale);
                int x = cursor.Position.X - hotspot.X, y = cursor.Position.Y - hotspot.Y;
                string shape = Program.StandardCursorShape(cursor.Cursor,
                    delegate(int id) { return Native.LoadCursor(IntPtr.Zero, new IntPtr(id)); });
                int frame = AnimationFrame(holding, Environment.TickCount);
                if (frame != lastFrame || holding != lastHolding || shape != lastShape)
                {
                    using (Bitmap bitmap = RenderPreview(scale, holding, frame, shape))
                    {
                        BitmapData data = bitmap.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.ReadOnly, PixelFormat.Format32bppPArgb);
                        try
                        {
                            if (copy == null || copy.Length != width * height * 4) copy = new byte[width * height * 4];
                            for (int row = 0; row < height; row++)
                                Marshal.Copy(IntPtr.Add(data.Scan0, row * data.Stride), copy, row * width * 4, width * 4);
                            Marshal.Copy(copy, 0, pixels, copy.Length);
                        }
                        finally { bitmap.UnlockBits(data); }
                    }
                    Pt target = new Pt { X = x, Y = y }, origin = new Pt();
                    Sz size = new Sz { X = width, Y = height };
                    Blend blend = new Blend { Alpha = 255, Format = 1 };
                    if (!UpdateLayeredWindow(window, screenDc, ref target, ref size, memoryDc, ref origin, 0, ref blend, 2))
                        throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
                    lastFrame = frame; lastHolding = holding; lastShape = shape; lastX = x; lastY = y;
                }
                else if (x != lastX || y != lastY)
                {
                    // Moving a cached tiny layered surface does not redraw the desktop.
                    if (!SetWindowPos(window, new IntPtr(-1), x, y, 0, 0, 0x0001 | 0x0010))
                        throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
                    lastX = x; lastY = y;
                }
                if (!visible) { ShowWindow(window, 4); visible = true; }
                if (!IsWindowVisible(window)) throw new InvalidOperationException("replacement pointer surface is not visible");
                // Publish a short hide lease only AFTER a successful visible paint.
                // While the independent guardian starts, retain the native cursor.
                if (!RequestReplacement(true))
                {
                    ShowWindow(window, 0); visible = false;
                    if (PointerVisibilityLease.Fault != null) throw new InvalidOperationException(PointerVisibilityLease.Fault);
                    return;
                }
                Msg msg;
                for (int n = 0; n < 8 && PeekMessage(out msg, window, 0, 0, 1); n++)
                {
                    if (msg.Message == 0x000F) ValidateRect(window, IntPtr.Zero);
                    else DispatchMessage(ref msg);
                }
            }
            catch (Exception error)
            {
                // This presentation is optional. A display failure must never block input,
                // leak a global cursor, or turn a recoverable Glow frame into a fatal one.
                Fault = error.GetType().Name + ": " + error.Message; failed = true; Dispose();
            }
        }

        static void EnsureSurface(int w, int h)
        {
            if (window == IntPtr.Zero)
            {
                window = CreateWindowEx(CompanionStyle, "STATIC", "DSH kite pointer", WS_POPUP | WS_DISABLED,
                    0, 0, w, h, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
                if (window == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
                // If exclusion is unavailable, omit the decoration rather than paint it
                // into evidence. WS_DISABLED + TRANSPARENT prevent input interception.
                if (!SetWindowDisplayAffinity(window, 0x11)) throw new InvalidOperationException("pointer capture exclusion unavailable");
                screenDc = GetDC(IntPtr.Zero); memoryDc = CreateCompatibleDC(screenDc);
                if (screenDc == IntPtr.Zero || memoryDc == IntPtr.Zero) throw new InvalidOperationException("pointer DC unavailable");
            }
            if (width == w && height == h && dib != IntPtr.Zero) return;
            ReleaseSurface();
            BitmapInfo info = new BitmapInfo(); info.Header.Size = (uint)Marshal.SizeOf(typeof(BitmapHeader));
            info.Header.Width = w; info.Header.Height = -h; info.Header.Planes = 1; info.Header.BitCount = 32;
            dib = CreateDIBSection(screenDc, ref info, 0, out pixels, IntPtr.Zero, 0);
            if (dib == IntPtr.Zero) throw new InvalidOperationException("pointer surface unavailable");
            oldBitmap = SelectObject(memoryDc, dib);
            if (oldBitmap == IntPtr.Zero || oldBitmap == new IntPtr(-1)) throw new InvalidOperationException("pointer bitmap unavailable");
            width = w; height = h;
        }

        // Offscreen previews and the live pointer share the exact painter/hotspot.
        public static Bitmap RenderPreview(float dpiScale, bool holding, int frame, string semantic = "arrow")
        { return KitePointerPainter.RenderPreview(dpiScale, holding, frame, semantic); }

        // A narrow seam for private-desktop tests; production uses the guardian lease.
        static bool RequestReplacement(bool show)
        { if (show) return PointerVisibilityLease.TryHide(); PointerVisibilityLease.Show(); return false; }

        public static void Hide()
        {
            RequestReplacement(false);
            if (window != IntPtr.Zero && visible) ShowWindow(window, 0);
            visible = false;
        }
        static void ReleaseSurface()
        {
            if (oldBitmap != IntPtr.Zero && oldBitmap != new IntPtr(-1) && memoryDc != IntPtr.Zero) SelectObject(memoryDc, oldBitmap);
            oldBitmap = IntPtr.Zero;
            if (dib != IntPtr.Zero) DeleteObject(dib);
            dib = IntPtr.Zero; pixels = IntPtr.Zero; width = height = 0; copy = null;
        }
        public static void Dispose()
        {
            Hide(); ReleaseSurface();
            PointerVisibilityLease.Dispose();
            if (memoryDc != IntPtr.Zero) DeleteDC(memoryDc);
            if (screenDc != IntPtr.Zero) ReleaseDC(IntPtr.Zero, screenDc);
            if (window != IntPtr.Zero) DestroyWindow(window);
            memoryDc = screenDc = window = monitor = IntPtr.Zero;
            lastFrame = -1; lastX = lastY = int.MinValue;
        }
    }
}

namespace DshComputerUse.Worker
{
public static class KitePointerPainter
{
    public const int LogicalWidth = 39, LogicalHeight = 44;
    public const float BodyScale = 0.75f, TiltDegrees = -25f;
    public static readonly PointF LogicalHotspot = new PointF(8, 4);
    static readonly double Angle = TiltDegrees * Math.PI / 180.0;

    static float Scale(float value)
    {
        if (float.IsNaN(value) || float.IsInfinity(value)) return 1f;
        return Math.Max(1f, Math.Min(4f, value));
    }

    public static Size CanvasSize(float dpiScale)
    {
        float s = Scale(dpiScale);
        return new Size((int)Math.Ceiling(LogicalWidth * s), (int)Math.Ceiling(LogicalHeight * s));
    }

    public static Point Hotspot(float dpiScale)
    {
        float s = Scale(dpiScale);
        return new Point((int)Math.Round(LogicalHotspot.X * s, MidpointRounding.AwayFromZero),
            (int)Math.Round(LogicalHotspot.Y * s, MidpointRounding.AwayFromZero));
    }

    // Source kite tip is (27,7). Rotation is counterclockwise in screen coordinates:
    // an upward-pointing head tilts toward the upper-left. Device-pixel H is shared
    // by the painter and the future cursor hotspot; it never depends on animation.
    public static PointF Transform(float x, float y, float dpiScale)
    {
        float s = Scale(dpiScale);
        Point h = Hotspot(s);
        double dx = x - 27, dy = y - 7;
        return new PointF(h.X + (float)(s * BodyScale * (Math.Cos(Angle) * dx - Math.Sin(Angle) * dy)),
            h.Y + (float)(s * BodyScale * (Math.Sin(Angle) * dx + Math.Cos(Angle) * dy)));
    }

    public static int AnimationFrame(bool holding, int tick)
    {
        if (!holding) return 16;
        double phase = (unchecked((uint)tick) % 2500) * 2 * Math.PI / 2500.0;
        return 7 + (int)Math.Round(4 * (1 - Math.Cos(phase)));
    }

    static PointF[] Shape(float s, params float[] xy)
    {
        PointF[] points = new PointF[xy.Length / 2];
        for (int i = 0; i < points.Length; i++) points[i] = Transform(xy[2 * i], xy[2 * i + 1], s);
        return points;
    }

    public static Bitmap RenderPreview(float dpiScale, bool holding, int frame, string semantic = "arrow")
    {
        float s = Scale(dpiScale);
        Size size = CanvasSize(s);
        Bitmap bitmap = new Bitmap(size.Width, size.Height, PixelFormat.Format32bppPArgb);
        float pulse = holding ? Math.Max(0f, Math.Min(1f, (frame - 7) / 8f)) : 1f;
        int bodyAlpha = holding ? 208 + (int)(36 * pulse) : 248;
        PointF[] kite = Shape(s, 27, 7, 41, 24, 27, 43, 13, 24);
        using (Graphics g = Graphics.FromImage(bitmap))
        {
            g.Clear(Color.Transparent);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;

            // A slim visible string attaches to the lower point. No satellite star,
            // duplicate arrow, end bead or external status symbol crowds the tip.
            using (Pen tail = new Pen(Color.FromArgb(holding ? 185 + (int)(35 * pulse) : 230, 39, 118, 224), 1.1f * s))
            {
                tail.StartCap = tail.EndCap = LineCap.Round;
                g.DrawBezier(tail, Transform(27, 43, s), Transform(25, 53, s),
                    Transform(11, 41, s), Transform(10, 53, s));
            }

            using (Pen halo = new Pen(Color.FromArgb(holding ? 8 + (int)(20 * pulse) : 28, 54, 132, 255), 2.5f * s))
                g.DrawPolygon(halo, kite);
            using (LinearGradientBrush fill = new LinearGradientBrush(Transform(22, 9, s), Transform(33, 43, s),
                Color.FromArgb(bodyAlpha, holding ? 49 : 57, holding ? 133 : 150, 250),
                Color.FromArgb(bodyAlpha, 20, 51, holding ? 128 : 151)))
                g.FillPolygon(fill, kite);
            using (SolidBrush facet = new SolidBrush(Color.FromArgb(holding ? 78 + (int)(25 * pulse) : 115, 160, 225, 255)))
                g.FillPolygon(facet, Shape(s, 27, 7, 41, 24, 27, 25));
            using (SolidBrush shade = new SolidBrush(Color.FromArgb(78, 6, 24, 79)))
                g.FillPolygon(shade, Shape(s, 27, 25, 41, 24, 27, 43));
            using (Pen rim = new Pen(Color.FromArgb(242, 191, 231, 255), Math.Max(0.85f, 0.85f * s)))
            {
                rim.LineJoin = LineJoin.Miter;
                g.DrawPolygon(rim, kite);
            }
            using (Pen spine = new Pen(Color.FromArgb(72, 213, 242, 255), 0.55f * s))
                g.DrawLine(spine, Transform(27, 8, s), Transform(27, 42, s));

            // The state mark stays legible at the dimmest hold frame. Geometry and
            // hotspot remain stationary; only light/alpha changes during breathing.
            if (NormalizeSemantic(semantic) == "arrow")
            using (SolidBrush mark = new SolidBrush(Color.FromArgb(245, 236, 249, 255)))
            {
                if (holding)
                {
                    g.FillPolygon(mark, Shape(s, 23.3f, 20.2f, 25.2f, 20.2f, 25.2f, 28.2f, 23.3f, 28.2f));
                    g.FillPolygon(mark, Shape(s, 29.1f, 20.2f, 31.0f, 20.2f, 31.0f, 28.2f, 29.1f, 28.2f));
                }
                else g.FillPolygon(mark, Shape(s, 24, 19.8f, 31.4f, 24.2f, 24, 28.6f));
            }
            DrawSemantic(g, s, semantic);
        }
        return bitmap;
    }

    public static string NormalizeSemantic(string semantic)
    {
        if (String.IsNullOrEmpty(semantic)) return "arrow";
        string value = semantic.Trim().ToLowerInvariant();
        if (value == "ibeam" || value == "i-beam") return "text";
        switch (value)
        {
            case "arrow": case "text": case "resize-ew": case "resize-ns":
            case "resize-nwse": case "resize-nesw": case "move": case "hand":
            case "cross": case "wait": case "app-starting": case "not-allowed": case "help":
                return value;
            default: return "unknown";
        }
    }

    // Every semantic is a small upright center mark. Neither the canvas, kite,
    // tail nor hotspot moves; holding keeps the same mark and only breathes.
    // An unknown native cursor gets a neutral dash, never a guessed resize/text mark.
    static void DrawSemantic(Graphics g, float s, string semantic)
    {
        semantic = NormalizeSemantic(semantic);
        if (semantic == "arrow") return;
        PointF center = Transform(27, 25, s);
        using (GraphicsPath path = new GraphicsPath())
        using (Matrix matrix = new Matrix(s, 0, 0, s, center.X, center.Y))
        {
            if (semantic == "text")
            {
                path.AddLine(-2, -4, 2, -4);
                path.StartFigure(); path.AddLine(0, -4, 0, 4);
                path.StartFigure(); path.AddLine(-2, 4, 2, 4);
            }
            else if (semantic.StartsWith("resize-"))
            {
                float angle = semantic == "resize-ns" ? 90 : semantic == "resize-nwse" ? 45 : semantic == "resize-nesw" ? -45 : 0;
                AddDoubleArrow(path, 4.0f, 1.9f);
                using (Matrix rotate = new Matrix()) { rotate.Rotate(angle); path.Transform(rotate); }
            }
            else if (semantic == "move")
            {
                AddDoubleArrow(path, 3.9f, 1.5f);
                using (GraphicsPath vertical = new GraphicsPath())
                using (Matrix rotate = new Matrix())
                {
                    AddDoubleArrow(vertical, 3.9f, 1.5f); rotate.Rotate(90); vertical.Transform(rotate);
                    path.AddPath(vertical, false);
                }
            }
            else if (semantic == "cross")
            {
                path.AddLine(-4, 0, 4, 0); path.StartFigure(); path.AddLine(0, -4, 0, 4);
            }
            else if (semantic == "not-allowed")
            {
                path.AddEllipse(-3.6f, -3.6f, 7.2f, 7.2f);
                path.StartFigure(); path.AddLine(-2.5f, 2.5f, 2.5f, -2.5f);
            }
            else if (semantic == "wait")
            {
                AddHourglass(path, 0, 0, 2.6f, 3.8f);
            }
            else if (semantic == "app-starting")
            {
                path.AddLines(new PointF[] { new PointF(-3.5f, 2.7f), new PointF(-3.5f, -3.8f), new PointF(-0.2f, -0.4f) });
                path.StartFigure(); AddHourglass(path, 1.8f, 1.2f, 1.5f, 2.6f);
            }
            else if (semantic == "help")
            {
                path.AddBezier(-2.4f, -2.4f, -2.0f, -5.3f, 4.1f, -4.0f, 1.7f, -1.3f);
                path.AddBezier(1.7f, -1.3f, 0.6f, -0.5f, 0, -0.4f, 0, 1.2f);
                path.StartFigure(); path.AddLine(0, 3.3f, 0, 3.6f);
            }
            else if (semantic == "hand")
            {
                path.AddPolygon(new PointF[] { new PointF(-3.7f, 0), new PointF(-2.4f, -1),
                    new PointF(-1, 0.4f), new PointF(-1, -4.2f), new PointF(0.6f, -4.2f),
                    new PointF(0.6f, -0.8f), new PointF(1.8f, -1.4f), new PointF(3, -0.5f),
                    new PointF(3.7f, 0.6f), new PointF(3.1f, 3.6f), new PointF(-0.2f, 3.9f), new PointF(-2, 2) });
            }
            else
            {
                path.AddLine(-2.1f, 0, 2.1f, 0);
            }
            path.Transform(matrix);
            using (Pen contrast = new Pen(Color.FromArgb(110, 8, 32, 89), 2.0f * s))
            using (Pen ink = new Pen(Color.FromArgb(semantic == "unknown" ? 180 : 248, 232, 247, 255), 1.0f * s))
            {
                contrast.LineJoin = ink.LineJoin = LineJoin.Round;
                contrast.StartCap = contrast.EndCap = ink.StartCap = ink.EndCap = LineCap.Round;
                g.DrawPath(contrast, path); g.DrawPath(ink, path);
            }
        }
    }

    static void AddDoubleArrow(GraphicsPath path, float radius, float head)
    {
        path.AddLine(-radius, 0, radius, 0); path.StartFigure();
        path.AddLines(new PointF[] { new PointF(-radius + head, -head), new PointF(-radius, 0), new PointF(-radius + head, head) });
        path.StartFigure();
        path.AddLines(new PointF[] { new PointF(radius - head, -head), new PointF(radius, 0), new PointF(radius - head, head) });
    }

    static void AddHourglass(GraphicsPath path, float x, float y, float width, float height)
    {
        path.AddLines(new PointF[] { new PointF(x - width, y - height), new PointF(x + width, y - height),
            new PointF(x - width, y + height), new PointF(x + width, y + height), new PointF(x - width, y - height) });
    }
}

}

namespace DshComputerUse.Worker
{
    public static class PointerVisibilityLease
    {
        const int Version = 1, Bytes = 128, ReadyOffset = 48, RestoredOffset = 52;
        const int LeaseMs = 500, RefreshMs = 100, StartupMs = 2000;
        const string Prefix = "Local\\DSH-CursorLease-";
        static readonly object Gate = new object();
        static Session current;
        static string fault;
        public static string Fault { get { lock (Gate) return fault; } }
        internal static long NowMs()
        { return (long)(System.Diagnostics.Stopwatch.GetTimestamp() * (1000.0 / System.Diagnostics.Stopwatch.Frequency)); }

        sealed class Session
        {
            public System.IO.MemoryMappedFiles.MemoryMappedFile Map;
            public System.IO.MemoryMappedFiles.MemoryMappedViewAccessor View;
            public System.Diagnostics.Process Guardian;
            public bool Ready, Revoked, Requested, Finished;
            public long Sequence, LastRefresh;
        }

        // Invoke ONLY after the overlay has been successfully presented at the
        // native hotspot. True means the ready guardian accepted a current lease,
        // not proof that pixels disappeared. Never blocks waiting for readiness.
        public static bool TryHide()
        {
            lock (Gate)
            {
                if (fault != null) return false;
                if (current != null && current.Finished) current = null;
                if (current == null)
                {
                    current = new Session(); Session launch = current;
                    System.Threading.ThreadPool.QueueUserWorkItem(delegate { StartAndMonitor(launch); });
                    return false;
                }
                Session s = current;
                if (s.Revoked || !s.Ready || s.View == null) return false;
                long now = NowMs();
                if (!s.Requested || now - s.LastRefresh >= RefreshMs)
                {
                    s.Requested = true; // Set before writing: unknown write outcome also needs cleanup.
                    try { WriteRequest(s, true, false, now); s.LastRefresh = now; }
                    catch (System.Exception e) { fault = "cursor lease write: " + e.Message; s.Revoked = true; return false; }
                }
                return true;
            }
        }

        // A nonblocking release request. Guardian observes it within its next
        // progressing <=20 ms poll; it is not a synchronous compositor fence.
        public static void Show()
        {
            lock (Gate)
            {
                Session s = current;
                if (s == null || s.Finished || s.Revoked) return;
                s.Revoked = true;
                if (s.View != null)
                {
                    try { WriteRequest(s, false, true, NowMs()); }
                    catch (System.Exception e) { fault = "cursor lease release: " + e.Message; }
                }
            }
        }
        public static void Dispose() { Show(); }

        static void WriteRequest(Session s, bool desired, bool revoked, long stamp)
        {
            long even = s.Sequence + 2;
            s.View.Write(16, even - 1); System.Threading.Thread.MemoryBarrier();
            s.View.Write(24, desired ? 1 : 0); s.View.Write(28, revoked ? 1 : 0); s.View.Write(32, stamp);
            System.Threading.Thread.MemoryBarrier(); s.View.Write(16, even); s.Sequence = even;
        }
        internal sealed class Request
        {
            public long Sequence, Stamp;
            public bool Desired, Revoked;
            public Request(long sequence, long stamp, bool desired, bool revoked)
            { Sequence = sequence; Stamp = stamp; Desired = desired; Revoked = revoked; }
        }
        internal static Request ReadRequest(System.IO.MemoryMappedFiles.MemoryMappedViewAccessor view)
        {
            long first = view.ReadInt64(16);
            if (first <= 0 || (first & 1) != 0) return null;
            System.Threading.Thread.MemoryBarrier();
            int desired = view.ReadInt32(24), revoked = view.ReadInt32(28); long stamp = view.ReadInt64(32);
            System.Threading.Thread.MemoryBarrier(); long second = view.ReadInt64(16);
            if (first != second || (desired != 0 && desired != 1) || (revoked != 0 && revoked != 1)) return null;
            return new Request(second, stamp, desired == 1, revoked == 1);
        }

        static void StartAndMonitor(Session s)
        {
            System.IO.MemoryMappedFiles.MemoryMappedFile map = null;
            System.IO.MemoryMappedFiles.MemoryMappedViewAccessor view = null;
            System.Diagnostics.Process child = null;
            bool restoreNeeded = false, exitConfirmed = false, stopAttempted = false;
            try
            {
                string name = Prefix + System.Guid.NewGuid().ToString("N");
                using (System.Diagnostics.Process owner = System.Diagnostics.Process.GetCurrentProcess())
                {
                    map = System.IO.MemoryMappedFiles.MemoryMappedFile.CreateNew(name, Bytes);
                    view = map.CreateViewAccessor(0, Bytes);
                    view.Write(0, Version); view.Write(4, owner.Id);
                    long start = owner.StartTime.ToUniversalTime().Ticks; view.Write(8, start);
                    lock (Gate)
                    {
                        s.Map = map; s.View = view;
                        if (s.Revoked) return; // No child and no Mag API if released during startup.
                        WriteRequest(s, false, false, NowMs());
                    }
                    var info = new System.Diagnostics.ProcessStartInfo(
                        System.Reflection.Assembly.GetExecutingAssembly().Location,
                        "--pointer-guardian " + name + " " + owner.Id + " " + start);
                    info.UseShellExecute = false; info.CreateNoWindow = true;
                    info.WindowStyle = System.Diagnostics.ProcessWindowStyle.Hidden;
                    child = System.Diagnostics.Process.Start(info);
                    if (child == null) throw new System.InvalidOperationException("guardian did not start");
                    lock (Gate) s.Guardian = child;
                }
                long began = NowMs();
                while (!child.WaitForExit(20))
                {
                    int status = view.ReadInt32(ReadyOffset);
                    lock (Gate) s.Ready = status == 1 && !s.Revoked;
                    if (status == 0 && NowMs() - began > StartupMs)
                    {
                        // Only our own Process handle is terminated. It was not
                        // ready, so TryHide has never authorized a hide request.
                        stopAttempted = true;
                        exitConfirmed = ConfirmExit(delegate { return child.HasExited; }, child.Kill, child.WaitForExit);
                        if (!exitConfirmed) throw new System.TimeoutException("guardian termination unconfirmed after 1000 ms");
                        throw new System.TimeoutException("guardian startup timeout");
                    }
                }
                exitConfirmed = true;
                lock (Gate)
                {
                    s.Ready = false;
                    restoreNeeded = s.Requested && view.ReadInt32(RestoredOffset) != 1;
                    if (!s.Revoked) fault = "pointer guardian ended; native cursor fallback";
                }
            }
            catch (System.Exception e)
            {
                lock (Gate) { s.Ready = false; fault = "pointer guardian: " + e.Message; restoreNeeded = s.Requested; }
                // An alive guardian remains the sole hide writer. Never race an
                // emergency show against a process that can still issue hide.
                if (child != null && !exitConfirmed && !stopAttempted)
                {
                    stopAttempted = true;
                    exitConfirmed = ConfirmExit(delegate { return child.HasExited; }, child.Kill, child.WaitForExit);
                }
                if (!exitConfirmed)
                {
                    restoreNeeded = false;
                    if (child != null) lock (Gate) fault += "; guardian exit unconfirmed, emergency show suppressed and further leases disabled";
                }
            }
            finally
            {
                // Guardian has ended before emergency restoration and before a
                // subsequent session may start. Old cleanup cannot unhide a new lease.
                if (restoreNeeded && exitConfirmed) EmergencyShow();
                lock (Gate)
                {
                    s.Ready = false; s.View = null; s.Map = null; s.Guardian = null;
                    if (view != null) view.Dispose(); if (map != null) map.Dispose();
                    if (child != null) child.Dispose(); s.Finished = true;
                }
            }
        }

        // Bounded process shutdown, shared with fake process tests. Failure is
        // explicit: the caller must not race show against a possible late hide.
        internal static bool ConfirmExit(System.Func<bool> hasExited, System.Action kill, System.Func<int, bool> wait)
        {
            try
            {
                if (hasExited()) return true;
                try { kill(); } catch { return hasExited(); }
                return wait(1000) || hasExited();
            }
            catch { return false; }
        }

        static void EmergencyShow()
        {
            var native = new NativeBackend(); bool initialized = false;
            try { initialized = native.Initialize(); if (!initialized || !native.Show(true)) lock (Gate) fault = "emergency cursor restore API failed"; }
            catch (System.Exception e) { lock (Gate) fault = "emergency cursor restore: " + e.Message; }
            finally { if (initialized) try { native.Uninitialize(); } catch { } }
        }

        internal interface Backend { bool Initialize(); bool Show(bool visible); void Uninitialize(); }
        sealed class NativeBackend : Backend
        {
            [System.Runtime.InteropServices.DllImport("Magnification.dll")] static extern bool MagInitialize();
            [System.Runtime.InteropServices.DllImport("Magnification.dll")] static extern bool MagShowSystemCursor(bool show);
            [System.Runtime.InteropServices.DllImport("Magnification.dll")] static extern bool MagUninitialize();
            public bool Initialize() { return MagInitialize(); }
            public bool Show(bool visible) { return MagShowSystemCursor(visible); }
            public void Uninitialize() { MagUninitialize(); }
        }
        internal sealed class Outcome
        { public bool HideAttempted, RestoreConfirmed, Success; public string Reason; }

        // Same loop is used in the actual guardian and deterministic fake-backend
        // tests. No wall-clock waiting or native API is required in those tests.
        internal static Outcome RunLease(Backend api, System.Func<Request> read,
            System.Func<long> now, System.Func<bool> ownerAlive, System.Action pause, System.Action ready)
        {
            var result = new Outcome(); bool initialized = false, hidden = false;
            long started = now(), latestSequence = 0, stamp = started; bool everRequested = false;
            try
            {
                initialized = api.Initialize();
                if (!initialized) { result.Reason = "initialize-failed"; return result; }
                ready();
                while (true)
                {
                    if (!ownerAlive()) { result.Reason = "owner-exited"; break; }
                    // Expiration is terminal even when a newer request has
                    // arrived while this process was not scheduled.
                    if (everRequested && now() - stamp >= LeaseMs) { result.Reason = "lease-expired"; break; }
                    Request request = read(); long currentTime = now();
                    if (request != null && request.Sequence > latestSequence)
                    {
                        latestSequence = request.Sequence;
                        if (request.Revoked || (!request.Desired && everRequested)) { result.Reason = "released"; break; }
                        if (request.Desired)
                        {
                            if (request.Stamp > currentTime || currentTime - request.Stamp >= LeaseMs)
                            { result.Reason = "expired-request"; break; }
                            everRequested = true; stamp = request.Stamp;
                            if (!hidden)
                            {
                                // Re-read the current complete request before the
                                // sole hide writer acts; queued old commands never apply.
                                Request newest = read();
                                if (newest == null || newest.Sequence != request.Sequence) { pause(); continue; }
                                if (!ownerAlive() || now() - stamp >= LeaseMs) { result.Reason = "expired-before-hide"; break; }
                                result.HideAttempted = true;
                                if (!api.Show(false)) { result.Reason = "hide-failed"; break; }
                                hidden = true;
                                // A release concurrent with the API is processed
                                // before sleeping or accepting another lease.
                                Request after = read();
                                if (after != null && after.Sequence > latestSequence && (after.Revoked || !after.Desired))
                                { result.Reason = "released-during-hide"; break; }
                            }
                        }
                    }
                    if (everRequested && currentTime - stamp >= LeaseMs) { result.Reason = "lease-expired"; break; }
                    if (!everRequested && currentTime - started >= StartupMs) { result.Reason = "unused"; break; }
                    pause();
                }
                result.Success = result.Reason != "hide-failed";
            }
            catch (System.Exception e) { result.Reason = "fault: " + e.Message; }
            finally
            {
                if (initialized)
                {
                    if (result.HideAttempted)
                    {
                        try { result.RestoreConfirmed = api.Show(true); }
                        catch { result.RestoreConfirmed = false; }
                        if (!result.RestoreConfirmed) result.Success = false;
                    }
                    try { api.Uninitialize(); } catch { result.Success = false; }
                }
            }
            return result;
        }

        // Dispatch this at the FIRST line of worker Main, before Panic.Init,
        // hooks, global brake, protocol stdout, or any other worker lifecycle.
        public static int GuardianMain(string name, int ownerPid, long ownerStartTicks)
        {
            if (System.IntPtr.Size != 8 || name == null || !name.StartsWith(Prefix, System.StringComparison.Ordinal) ||
                name.Length != Prefix.Length + 32) return 2;
            try
            {
                using (System.Diagnostics.Process owner = System.Diagnostics.Process.GetProcessById(ownerPid))
                using (System.Diagnostics.Process self = System.Diagnostics.Process.GetCurrentProcess())
                using (var map = System.IO.MemoryMappedFiles.MemoryMappedFile.OpenExisting(name))
                using (var view = map.CreateViewAccessor(0, Bytes))
                {
                    if (owner.StartTime.ToUniversalTime().Ticks != ownerStartTicks || owner.SessionId != self.SessionId ||
                        view.ReadInt32(0) != Version || view.ReadInt32(4) != ownerPid || view.ReadInt64(8) != ownerStartTicks) return 3;
                    Outcome result = RunLease(new NativeBackend(), delegate { return ReadRequest(view); }, NowMs,
                        delegate { try { return !owner.HasExited; } catch { return false; } },
                        delegate { System.Threading.Thread.Sleep(20); },
                        delegate { view.Write(ReadyOffset, 1); });
                    view.Write(RestoredOffset, result.RestoreConfirmed ? 1 : 0);
                    System.Threading.Thread.MemoryBarrier(); view.Write(ReadyOffset, result.Success ? 2 : 3);
                    return result.Success ? 0 : 4;
                }
            }
            catch { return 5; }
        }
    }
}
