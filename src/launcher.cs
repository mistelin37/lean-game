using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("LEAN GAME")]
[assembly: AssemblyDescription("LEAN GAME launcher")]
[assembly: AssemblyProduct("LEAN GAME")]
[assembly: AssemblyCompany("siyuan lin")]
[assembly: AssemblyCopyright("Copyright © siyuan lin")]

class Program {
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [STAThread]
    static void Main(string[] args) {
        try { SetProcessDPIAware(); } catch {}
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new LauncherForm(args));
    }
}

class LauncherForm : Form {
    private readonly string[] launchArgs;
    private readonly Label status;
    private readonly TextBox urlBox;
    private readonly Button copyButton;
    private Process server;
    private string url = "";

    public LauncherForm(string[] args) {
        launchArgs = args;
        Text = "LEAN GAME";
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(460, 190);
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = true;
        BackColor = Color.FromArgb(30, 30, 30);
        ForeColor = Color.White;
        Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Regular, GraphicsUnit.Point);

        status = new Label();
        status.Dock = DockStyle.Top;
        status.Height = 64;
        status.Text = "请使用浏览器打开该地址。";
        status.TextAlign = ContentAlignment.MiddleCenter;
        status.ForeColor = Color.FromArgb(235, 235, 235);
        status.Font = new Font("Microsoft YaHei UI", 10.5f, FontStyle.Regular, GraphicsUnit.Point);

        urlBox = new TextBox();
        urlBox.Dock = DockStyle.Fill;
        urlBox.ReadOnly = true;
        urlBox.BackColor = Color.FromArgb(45, 45, 48);
        urlBox.ForeColor = Color.White;
        urlBox.BorderStyle = BorderStyle.FixedSingle;
        urlBox.Font = new Font("Consolas", 10.5f, FontStyle.Regular, GraphicsUnit.Point);
        urlBox.Margin = new Padding(0);

        copyButton = new Button();
        copyButton.Text = "复制";
        copyButton.FlatStyle = FlatStyle.Flat;
        copyButton.FlatAppearance.BorderColor = Color.FromArgb(100, 100, 105);
        copyButton.BackColor = Color.FromArgb(60, 60, 64);
        copyButton.ForeColor = Color.White;
        copyButton.Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Regular, GraphicsUnit.Point);
        copyButton.Click += delegate { CopyUrl(); };

        Panel row = new Panel();
        row.Dock = DockStyle.Fill;
        row.Padding = new Padding(14, 8, 14, 8);
        Panel buttons = new Panel();
        buttons.Dock = DockStyle.Bottom;
        buttons.Height = 54;
        buttons.Padding = new Padding(14, 6, 14, 8);
        copyButton.Dock = DockStyle.Right;
        copyButton.Width = 78;
        urlBox.Dock = DockStyle.Fill;
        row.Controls.Add(urlBox);
        buttons.Controls.Add(copyButton);
        Controls.Add(row);
        Controls.Add(buttons);
        Controls.Add(status);

        Shown += delegate { StartServer(); };
        FormClosing += delegate { ShutdownServer(); };
    }

    private void StartServer() {
        try {
            string dir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
            string projectDir = Path.GetDirectoryName(dir);
            string serverPath = Path.Combine(projectDir, "src", "server.js");
            if (!File.Exists(serverPath)) {
                Fail("找不到 server.js：" + serverPath);
                return;
            }
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = "node.exe";
            psi.Arguments = "--use-system-ca src\\server.js";
            foreach (string a in launchArgs) psi.Arguments += " " + Quote(a);
            psi.WorkingDirectory = projectDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            server = Process.Start(psi);
            if (server == null) { Fail("无法启动 Node.js。"); return; }
            server.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) OnServerOutput(e.Data); };
            server.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) OnServerOutput(e.Data); };
            server.BeginOutputReadLine();
            server.BeginErrorReadLine();
        } catch (Exception e) {
            Fail("无法启动 Node.js：" + e.Message);
        }
    }

    private void OnServerOutput(string line) {
        if (InvokeRequired) { BeginInvoke(new Action<string>(OnServerOutput), line); return; }
        int idx = line.IndexOf("http://localhost:", StringComparison.OrdinalIgnoreCase);
        if (idx >= 0) {
            string found = line.Substring(idx).Trim();
            url = found;
            urlBox.Text = url;
            status.Text = "请使用浏览器打开该地址。";
        }
    }

    private void CopyUrl() {
        if (url.Length == 0) return;
        try {
            Clipboard.SetText(url);
        } catch (Exception) {
            // 保留固定提示文字。
        }
    }

    private void Fail(string message) {
        // 启动失败时仍保留固定提示；详细原因通过错误对话框展示。
        try { MessageBox.Show(this, message, "LEAN GAME", MessageBoxButtons.OK, MessageBoxIcon.Error); } catch {}
        urlBox.Text = "";
    }

    private void ShutdownServer() {
        if (server == null) return;
        try { if (!server.HasExited) server.Kill(); } catch {}
        server = null;
    }

    private static string Quote(string s) {
        if (s.Length == 0) return "\"\"";
        if (s.IndexOfAny(new char[] { ' ', '\t', '\"' }) < 0) return s;
        return "\"" + s.Replace("\"", "\\\"") + "\"";
    }
}
