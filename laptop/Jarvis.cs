// Jarvis on Windows: waits for a key, then opens a small window that listens
// and talks. The window is the browser that comes with Windows, because it
// already has good speech recognition and natural voices, both free.
//
// This program holds no conversation itself. It serves the window's page on
// this computer only, tells it when the key was pressed, and gives it the key
// that lets this laptop talk to the "voice" function.
//
// Built on the laptop by Install.ps1 with the compiler inside Windows, which
// knows C# 5, so nothing newer is used here.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

static class Jarvis
{
    const int Port = 47821;
    const string Title = "Jarvis \u2022 Voice";   // the page's title; how its window is found
    static readonly string Home = AppDomain.CurrentDomain.BaseDirectory;
    static readonly string Data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Jarvis");
    static readonly string SettingsFile = Path.Combine(Home, "settings.txt");

#if SPEECH
    const bool HasSpeech = true;
#else
    const bool HasSpeech = false;
#endif

    static NotifyIcon tray;
    static Listener listener;
    static readonly object gate = new object();
    static int presses;          // how many times the key was pressed
    static DateTime pressedAt;

    [STAThread]
    static void Main()
    {
        bool first;
        using (var one = new Mutex(true, "Local\\JarvisVoice", out first))
        {
            if (!first) return;
            Application.EnableVisualStyles();
            var server = new HttpListener();
            server.Prefixes.Add("http://localhost:" + Port + "/");
            try { server.Start(); }
            catch (Exception e) { MessageBox.Show("Jarvis could not start: " + e.Message, "Jarvis"); return; }
            var loop = new Thread(delegate() { Serve(server); });
            loop.IsBackground = true;
            loop.Start();
#if SPEECH
            Speech.Use(Path.Combine(Data, "speech"));
            // Loading the voice takes seconds, so do it before it is needed.
            ThreadPool.QueueUserWorkItem(delegate { try { Speech.Wav("Ready.", 1f); } catch (Exception) { } });
#endif

            var menu = new ContextMenuStrip();
            var talk = menu.Items.Add("Talk", null, delegate { Press(); });
            menu.Items.Add("Change the key", null, delegate { Process.Start("notepad.exe", "\"" + SettingsFile + "\""); });
            menu.Items.Add("Quit Jarvis", null, delegate { Application.Exit(); });
            tray = new NotifyIcon { Icon = Dot(), Visible = true, ContextMenuStrip = menu };
            tray.MouseClick += delegate(object s, MouseEventArgs e) { if (e.Button == MouseButtons.Left) Press(); };

            listener = new Listener();
            UseKey(talk);
            // Saving settings.txt takes effect straight away.
            var changed = DateTime.MinValue;
            try { changed = File.GetLastWriteTimeUtc(SettingsFile); } catch { }
            var watch = new System.Windows.Forms.Timer { Interval = 2000, Enabled = true };
            watch.Tick += delegate
            {
                try
                {
                    var now = File.GetLastWriteTimeUtc(SettingsFile);
                    if (now != changed) { changed = now; UseKey(talk); }
                }
                catch { }
            };
            Application.Run();
            tray.Visible = false;
            GC.KeepAlive(one);
        }
    }

    static void UseKey(ToolStripItem talk)
    {
        string name = Setting("key", "F9");
        uint mods; Keys key;
        bool ok = ParseKey(name, out mods, out key) && listener.Use(mods, key);
        talk.Text = ok ? "Talk (" + name + ")" : "Talk";
        tray.Text = ok ? "Jarvis: press " + name + " to talk" : "Jarvis: click to talk";
        if (!ok) tray.ShowBalloonTip(8000, "Jarvis", "I can't use " + name + " because another program has it or it isn't a key. Right-click me and choose Change the key.", ToolTipIcon.Warning);
    }

    public static bool ParseKey(string text, out uint mods, out Keys key)
    {
        mods = 0; key = Keys.None;
        foreach (var raw in text.Split('+'))
        {
            var part = raw.Trim();
            switch (part.ToLowerInvariant())
            {
                case "alt": mods |= 1; continue;
                case "ctrl": case "control": mods |= 2; continue;
                case "shift": mods |= 4; continue;
                case "win": mods |= 8; continue;
            }
            if (key != Keys.None) return false;
            if (part.Length == 1 && char.IsDigit(part[0])) part = "D" + part;
            int number;
            if (int.TryParse(part, out number) || !Enum.TryParse(part, true, out key) || key == Keys.None) return false;
        }
        // A bare letter would swallow that letter in every program.
        return key != Keys.None && (mods != 0 || (key >= Keys.F1 && key <= Keys.F24) || key == Keys.Pause || key == Keys.Scroll);
    }

    static string Setting(string name, string fallback)
    {
        try
        {
            foreach (var line in File.ReadAllLines(SettingsFile))
            {
                int eq = line.IndexOf('=');
                if (eq > 0 && line.Substring(0, eq).Trim().ToLowerInvariant() == name && line.Substring(eq + 1).Trim() != "") return line.Substring(eq + 1).Trim();
            }
        }
        catch (IOException) { }
        return fallback;
    }

    static void Press()
    {
        lock (gate) { presses++; pressedAt = DateTime.UtcNow; Monitor.PulseAll(gate); }
        IntPtr window = FindWindow();
        if (window != IntPtr.Zero) { Native.ShowWindow(window, 9); Native.SetForegroundWindow(window); return; }
        string browser = Browser();
        if (browser == null) { tray.ShowBalloonTip(8000, "Jarvis", "I need Microsoft Edge or Google Chrome.", ToolTipIcon.Warning); return; }
        // Its own profile keeps the microphone permission, and these options,
        // apart from your normal browsing.
        Process.Start(browser, "--app=http://localhost:" + Port + "/ --user-data-dir=\"" + Path.Combine(Data, "browser") + "\""
            + " --no-first-run --no-default-browser-check --autoplay-policy=no-user-gesture-required --window-size=420,620"
            + " --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows");
    }

    static string Browser()
    {
        var exes = new List<string> { "msedge.exe", "chrome.exe" };
        if (Setting("browser", "edge").ToLowerInvariant() == "chrome") exes.Reverse();
        foreach (var exe in exes)
            foreach (var hive in new[] { Registry.CurrentUser, Registry.LocalMachine })
                using (var k = hive.OpenSubKey("SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\" + exe))
                {
                    var path = k == null ? null : k.GetValue(null) as string;
                    if (path != null && File.Exists(path.Trim('"'))) return path.Trim('"');
                }
        return null;
    }

    static IntPtr FindWindow()
    {
        IntPtr found = IntPtr.Zero;
        Native.EnumWindows(delegate(IntPtr h, IntPtr l)
        {
            var text = new StringBuilder(200);
            Native.GetWindowText(h, text, text.Capacity);
            if (!Native.IsWindowVisible(h) || text.ToString().IndexOf(Title, StringComparison.Ordinal) < 0) return true;
            found = h;
            return false;
        }, IntPtr.Zero);
        return found;
    }

    // ---- the page, served to this computer only ----

    static void Serve(HttpListener server)
    {
        while (server.IsListening)
        {
            HttpListenerContext c;
            try { c = server.GetContext(); } catch (Exception) { return; }
            ThreadPool.QueueUserWorkItem(delegate { try { Answer(c); } catch (Exception) { } finally { try { c.Response.Close(); } catch (Exception) { } } });
        }
    }

    static void Answer(HttpListenerContext c)
    {
        string path = c.Request.Url.AbsolutePath;
        c.Response.Headers["Cache-Control"] = "no-store";
        c.Response.Headers["X-Frame-Options"] = "DENY";
        if (path == "/") { Send(c, "text/html; charset=utf-8", File.ReadAllBytes(Path.Combine(Home, "web", "index.html"))); return; }
        if (path == "/voice.js") { Send(c, "text/javascript; charset=utf-8", File.ReadAllBytes(Path.Combine(Home, "web", "voice.js"))); return; }
        // The rest is for our own page. Browsers always say when another site asks.
        if (c.Request.Headers["Sec-Fetch-Site"] != "same-origin") { c.Response.StatusCode = 403; return; }
        if (path == "/config") Send(c, "application/json", Encoding.UTF8.GetBytes("{\"url\":\"" + Setting("url", "") + "\",\"key\":\"" + DeviceKey() + "\",\"hotkey\":\"" + Setting("key", "F9").Replace("\\", "").Replace("\"", "") + "\",\"speech\":" + (HasSpeech ? "true" : "false") + "}"));
#if SPEECH
        else if (path == "/say" && c.Request.HttpMethod == "POST")
        {
            string text;
            using (var r = new StreamReader(c.Request.InputStream, Encoding.UTF8)) text = r.ReadToEnd();
            float speed;
            if (!float.TryParse(Setting("speed", "1.12"), NumberStyles.Float, CultureInfo.InvariantCulture, out speed) || !(speed >= 0.5f && speed <= 2f)) speed = 1.12f;
            byte[] wav;
            // Nothing is sent on failure but the status, and the page uses the browser's voice.
            try { wav = Speech.Wav(text, speed); } catch (Exception) { c.Response.StatusCode = 503; return; }
            Send(c, "audio/wav", wav);
        }
#endif
        else if (path == "/hide" && c.Request.HttpMethod == "POST") { var w = FindWindow(); if (w != IntPtr.Zero) Native.ShowWindow(w, 6); }
        else if (path == "/presses") Presses(c);
        else if (path == "/timing" && c.Request.HttpMethod == "POST")
        {
            string line;
            using (var r = new StreamReader(c.Request.InputStream, Encoding.UTF8)) line = r.ReadToEnd();
            var log = Path.Combine(Data, "timing.log");
            lock (gate)
            {
                if (File.Exists(log) && new FileInfo(log).Length > 200000) File.Delete(log);
                if (line.Length < 200) File.AppendAllText(log, DateTime.Now.ToString("s") + " " + line + "\r\n");
            }
        }
        else c.Response.StatusCode = 404;
    }

    static void Send(HttpListenerContext c, string type, byte[] body)
    {
        c.Response.ContentType = type;
        c.Response.OutputStream.Write(body, 0, body.Length);
    }

    // A stream that says "press" each time the key is pressed. A press from the
    // last few seconds counts, because it is what opened the window.
    static void Presses(HttpListenerContext c)
    {
        c.Response.ContentType = "text/event-stream";
        c.Response.SendChunked = true;
        int seen;
        lock (gate) seen = DateTime.UtcNow - pressedAt < TimeSpan.FromSeconds(15) ? presses - 1 : presses;
        while (true)
        {
            bool pressed;
            lock (gate)
            {
                if (presses == seen) Monitor.Wait(gate, 5000);
                pressed = presses != seen;
                seen = presses;
                if (pressed) pressedAt = DateTime.MinValue;
            }
            var line = Encoding.UTF8.GetBytes(pressed ? "data: press\n\n" : ": still here\n\n");
            c.Response.OutputStream.Write(line, 0, line.Length);
            c.Response.OutputStream.Flush();
        }
    }

    // Encrypted by Install.ps1 so that only this Windows account can read it.
    static string DeviceKey()
    {
        try { return Encoding.UTF8.GetString(ProtectedData.Unprotect(File.ReadAllBytes(Path.Combine(Data, "key.bin")), null, DataProtectionScope.CurrentUser)); }
        catch (Exception) { return ""; }
    }

    static Icon Dot()
    {
        using (var b = new Bitmap(32, 32))
        using (var g = Graphics.FromImage(b))
        {
            g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            using (var ring = new Pen(Color.FromArgb(143, 160, 114), 4)) g.DrawEllipse(ring, 3, 3, 25, 25);
            using (var fill = new SolidBrush(Color.FromArgb(163, 177, 137))) g.FillEllipse(fill, 10, 10, 11, 11);
            return Icon.FromHandle(b.GetHicon());
        }
    }

    class Listener : NativeWindow
    {
        bool on;
        public Listener() { CreateHandle(new CreateParams()); }
        public bool Use(uint mods, Keys key)
        {
            if (on) Native.UnregisterHotKey(Handle, 1);
            return on = Native.RegisterHotKey(Handle, 1, mods | 0x4000, (uint)key); // 0x4000: holding it is one press
        }
        protected override void WndProc(ref Message m)
        {
            if (m.Msg == 0x0312) Press();
            base.WndProc(ref m);
        }
    }

    static class Native
    {
        public delegate bool EnumProc(IntPtr h, IntPtr l);
        [DllImport("user32.dll")] public static extern bool RegisterHotKey(IntPtr h, int id, uint mods, uint key);
        [DllImport("user32.dll")] public static extern bool UnregisterHotKey(IntPtr h, int id);
        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int how);
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    }
}
