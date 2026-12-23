// Jarvis's own voice, made on this computer by the free Kokoro model through
// sherpa-onnx, so what it says is never sent anywhere to be read aloud. Install.ps1 downloads
// both. Without them Jarvis is built without this file and uses the browser's voice.
using System;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using SherpaOnnx;

static class Speech
{
    const int George = 26;   // the voice's number inside voices.bin
    static readonly object gate = new object();
    static string folder;
    static OfflineTts tts;

    // Call before anything else here: it says where the speech files are.
    public static void Use(string where)
    {
        folder = where;
        AppDomain.CurrentDomain.AssemblyResolve += delegate(object s, ResolveEventArgs e)
        {
            string file = Path.Combine(where, new AssemblyName(e.Name).Name + ".dll");
            return File.Exists(file) ? Assembly.LoadFrom(file) : null;
        };
        try { SetDllDirectory(where); } catch (EntryPointNotFoundException) { } catch (DllNotFoundException) { }
    }

    // Takes a few seconds, so Jarvis does it as soon as it starts.
    public static void Load()
    {
        lock (gate)
        {
            if (tts != null) return;
            string model = Path.Combine(folder, "kokoro-multi-lang-v1_0");
            var c = new OfflineTtsConfig();
            c.Model.Kokoro.Model = Path.Combine(model, "model.onnx");
            c.Model.Kokoro.Voices = Path.Combine(model, "voices.bin");
            c.Model.Kokoro.Tokens = Path.Combine(model, "tokens.txt");
            c.Model.Kokoro.DataDir = Path.Combine(model, "espeak-ng-data");
            c.Model.Kokoro.Lexicon = Path.Combine(model, "lexicon-gb-en.txt");
            c.Model.Kokoro.Lang = "en";   // espeak's name for British English
            c.Model.NumThreads = Math.Max(1, Math.Min(6, Environment.ProcessorCount * 3 / 4));
            c.Model.Provider = "cpu";
            c.MaxNumSentences = 1;
            tts = new OfflineTts(c);
        }
    }

    // One piece of speech at a time, as a WAV file.
    public static byte[] Wav(string text, float speed)
    {
        lock (gate)
        {
            Load();
            var audio = tts.Generate(text, speed, George);
            // A sentence ends in a breath. A piece of one runs straight on.
            string t = text.TrimEnd('"', '\'', ')', ' ');
            bool ends = t.EndsWith(".") || t.EndsWith("!") || t.EndsWith("?");
            try { return Wav(audio.Samples, audio.SampleRate, ends ? 0.2f : 0.05f); } finally { audio.Dispose(); }
        }
    }

    static byte[] Wav(float[] samples, int rate, float tail)
    {
        // The model leaves silence at both ends, which would sound like dawdling.
        int from = 0, to = samples.Length;
        while (from < to && Math.Abs(samples[from]) < 0.01f) from++;
        while (to > from && Math.Abs(samples[to - 1]) < 0.01f) to--;
        from = Math.Max(0, from - rate / 50);
        to = Math.Min(samples.Length, to + (int)(rate * tail));
        int bytes = (to - from) * 2;
        using (var m = new MemoryStream(44 + bytes))
        using (var w = new BinaryWriter(m))
        {
            w.Write(0x46464952); w.Write(36 + bytes); w.Write(0x45564157);              // RIFF, WAVE
            w.Write(0x20746d66); w.Write(16); w.Write((short)1); w.Write((short)1);      // fmt, PCM, mono
            w.Write(rate); w.Write(rate * 2); w.Write((short)2); w.Write((short)16);
            w.Write(0x61746164); w.Write(bytes);                                         // data
            for (int i = from; i < to; i++) w.Write((short)(Math.Max(-1f, Math.Min(1f, samples[i])) * 32767));
            w.Flush();
            return m.ToArray();
        }
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool SetDllDirectory(string path);
}
