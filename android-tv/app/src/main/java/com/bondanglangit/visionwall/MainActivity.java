package com.bondanglangit.visionwall;

import android.annotation.SuppressLint;
import android.app.AlertDialog;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.graphics.Bitmap;
import android.os.Bundle;
import android.text.InputType;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.Spinner;
import android.widget.TextView;

import androidx.appcompat.app.AppCompatActivity;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

public class MainActivity extends AppCompatActivity {

    public static final String PREFS_NAME = "bl_visionwall_prefs";
    public static final String KEY_SERVER_URL = "server_url";
    public static final String KEY_ORIENTATION = "orientation";
    public static final String KEY_AUTO_START = "auto_start";
    private static final String KEY_IS_CONFIGURED = "is_configured";

    private WebView webView;
    private ProgressBar progressBar;
    private LinearLayout errorView;
    private TextView errorText;
    private SharedPreferences prefs;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON | WindowManager.LayoutParams.FLAG_FULLSCREEN);
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);

        prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        applyOrientation();

        setContentView(R.layout.activity_main);
        hideSystemUI();

        webView = findViewById(R.id.webView);
        progressBar = findViewById(R.id.progressBar);
        errorView = findViewById(R.id.errorView);
        errorText = findViewById(R.id.errorText);

        Button retryBtn = findViewById(R.id.retryBtn);
        Button settingsBtn = findViewById(R.id.settingsServerBtn);

        retryBtn.setOnClickListener(v -> loadServerUrl());
        settingsBtn.setOnClickListener(v -> showAppSettingsDialog(false));

        webView.addJavascriptInterface(new Object() {
            @JavascriptInterface
            public void openSettings() {
                runOnUiThread(() -> showAppSettingsDialog(false));
            }
        }, "AndroidApp");

        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);
        cookieManager.setAcceptThirdPartyCookies(webView, true);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setTextZoom(85);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);

        webView.setWebChromeClient(new WebChromeClient());
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                progressBar.setVisibility(View.VISIBLE);
                errorView.setVisibility(View.GONE);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                progressBar.setVisibility(View.GONE);
                cookieManager.flush();
                // Sembunyikan sidebar & tampilkan workspace penuh di Android TV / STB
                String fitJs = "(function(){"
                        + "var s=document.getElementById('bl-android-fit');"
                        + "if(!s){s=document.createElement('style');s.id='bl-android-fit';document.head.appendChild(s);}"
                        + "var w=window.innerWidth||1280;"
                        + "var z=w<960?Math.max(0.72,Math.min(1,w/980)):1;"
                        + "s.textContent='html,body{width:100vw!important;height:100vh!important;margin:0!important;padding:0!important;overflow:hidden!important;}'"
                        + "+'.app{zoom:'+z+'!important;width:calc(100vw / '+z+')!important;height:calc(100vh / '+z+')!important;grid-template-columns:1fr!important;border-radius:0!important;border:0!important;}'"
                        + "+'.sidebar{display:none!important;}';"
                        + "})();";
                view.evaluateJavascript(fitJs, null);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    progressBar.setVisibility(View.GONE);
                    errorText.setText("Gagal terhubung ke:\n" + getServerUrl() + "\n(" + error.getDescription() + ")");
                    errorView.setVisibility(View.VISIBLE);
                }
            }
        });

        if (!prefs.getBoolean(KEY_IS_CONFIGURED, false)) {
            showAppSettingsDialog(true);
        } else {
            loadServerUrl();
        }
    }

    private String getServerUrl() {
        String url = prefs.getString(KEY_SERVER_URL, getString(R.string.default_server_url));
        return url != null ? url.trim() : getString(R.string.default_server_url);
    }

    private void applyOrientation() {
        String mode = prefs.getString(KEY_ORIENTATION, "landscape");
        if ("portrait".equals(mode)) {
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT);
        } else if ("auto".equals(mode)) {
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_FULL_SENSOR);
        } else {
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
        }
    }

    private void loadServerUrl() {
        errorView.setVisibility(View.GONE);
        webView.loadUrl(getServerUrl());
    }

    private void showAppSettingsDialog(boolean isFirstRun) {
        int pad = (int) (20 * getResources().getDisplayMetrics().density);
        LinearLayout container = new LinearLayout(this);
        container.setOrientation(LinearLayout.VERTICAL);
        container.setPadding(pad, pad / 2, pad, 0);

        TextView urlLabel = new TextView(this);
        urlLabel.setText("URL Backend / Web:");
        urlLabel.setPadding(0, 0, 0, pad / 4);
        container.addView(urlLabel);

        final EditText urlInput = new EditText(this);
        urlInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        urlInput.setText(getServerUrl());
        urlInput.setSelection(urlInput.getText().length());
        container.addView(urlInput);

        TextView orientLabel = new TextView(this);
        orientLabel.setText("Orientasi Layar:");
        orientLabel.setPadding(0, pad / 2, 0, pad / 4);
        container.addView(orientLabel);

        final Spinner orientSpinner = new Spinner(this);
        String[] orientLabels = new String[]{"Landscape (TV / STB)", "Portrait", "Otomatis (Sensor)"};
        final String[] orientValues = new String[]{"landscape", "portrait", "auto"};
        ArrayAdapter<String> adapter = new ArrayAdapter<>(this, android.R.layout.simple_spinner_item, orientLabels);
        adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        orientSpinner.setAdapter(adapter);

        String currentOrient = prefs.getString(KEY_ORIENTATION, "landscape");
        for (int i = 0; i < orientValues.length; i++) {
            if (orientValues[i].equals(currentOrient)) {
                orientSpinner.setSelection(i);
                break;
            }
        }
        container.addView(orientSpinner);

        final CheckBox autoStartCheck = new CheckBox(this);
        autoStartCheck.setText("Jalankan otomatis saat TV/STB dinyalakan (Auto Start on Boot)");
        autoStartCheck.setChecked(prefs.getBoolean(KEY_AUTO_START, false));
        LinearLayout.LayoutParams cbParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
        );
        cbParams.topMargin = pad / 2;
        autoStartCheck.setLayoutParams(cbParams);
        container.addView(autoStartCheck);

        AlertDialog.Builder builder = new AlertDialog.Builder(this)
                .setTitle(isFirstRun ? "Setup Awal BL VisionWall" : "Pengaturan BL VisionWall")
                .setMessage(isFirstRun
                        ? "Tentukan alamat web VisionWall dan preferensi perangkat sebelum memulai:"
                        : "Tekan MENU pada remote atau ikon ⚙ di bawah untuk membuka pengaturan ini.")
                .setView(container)
                .setCancelable(!isFirstRun)
                .setPositiveButton(isFirstRun ? "Simpan & Mulai" : "Simpan & Muat", (dialog, which) -> {
                    String nextUrl = urlInput.getText().toString().trim();
                    if (nextUrl.isEmpty()) nextUrl = getString(R.string.default_server_url);
                    if (!nextUrl.startsWith("http://") && !nextUrl.startsWith("https://")) {
                        nextUrl = "https://" + nextUrl;
                    }
                    String selectedOrient = orientValues[orientSpinner.getSelectedItemPosition()];
                    boolean autoStart = autoStartCheck.isChecked();

                    prefs.edit()
                            .putString(KEY_SERVER_URL, nextUrl)
                            .putString(KEY_ORIENTATION, selectedOrient)
                            .putBoolean(KEY_AUTO_START, autoStart)
                            .putBoolean(KEY_IS_CONFIGURED, true)
                            .apply();

                    applyOrientation();
                    loadServerUrl();
                });

        if (!isFirstRun) {
            builder.setNeutralButton("Muat Ulang", (dialog, which) -> webView.reload());
            builder.setNegativeButton("Batal", null);
        }

        builder.show();
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (event.getAction() == KeyEvent.ACTION_DOWN) {
            int code = event.getKeyCode();

            if (code == KeyEvent.KEYCODE_MENU || code == KeyEvent.KEYCODE_INFO || code == KeyEvent.KEYCODE_SETTINGS) {
                showAppSettingsDialog(false);
                return true;
            }

            if (code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT) {
                String arrow = (code == KeyEvent.KEYCODE_DPAD_LEFT) ? "ArrowLeft" : "ArrowRight";
                String js = "(function(){"
                        + "var a=document.activeElement;"
                        + "if(a && (a.tagName==='INPUT'||a.tagName==='TEXTAREA'||a.tagName==='SELECT')) return false;"
                        + "if(typeof navigateGrid==='function' && document.getElementById('pageNav') && !document.getElementById('pageNav').hidden){"
                        + "document.dispatchEvent(new KeyboardEvent('keydown',{key:'" + arrow + "'})); return true;"
                        + "} return false;"
                        + "})();";
                webView.evaluateJavascript(js, result -> {
                    if (!"true".equals(result)) {
                        super.dispatchKeyEvent(event);
                    }
                });
                return true;
            }
        }
        return super.dispatchKeyEvent(event);
    }

    @Override
    public void onBackPressed() {
        if (webView.canGoBack()) {
            webView.goBack();
        } else {
            new AlertDialog.Builder(this)
                    .setTitle("BL VisionWall")
                    .setMessage("Keluar dari aplikasi atau buka pengaturan?")
                    .setPositiveButton("Keluar", (d, w) -> finish())
                    .setNeutralButton("Pengaturan", (d, w) -> showAppSettingsDialog(false))
                    .setNegativeButton("Batal", null)
                    .show();
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) hideSystemUI();
    }

    private void hideSystemUI() {
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (controller != null) {
            controller.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            controller.hide(WindowInsetsCompat.Type.systemBars());
        }
        View decorView = getWindow().getDecorView();
        decorView.setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                        | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                        | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_FULLSCREEN
        );
    }
}
