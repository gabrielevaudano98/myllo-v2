package it.myllo.pilot;

import static org.junit.Assert.assertEquals;

import android.os.SystemClock;
import android.provider.Settings;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class OfflineDraftsTest {
    private static final String FLAT = "Rinnovo vano scala";
    private static final String ROOMS = "Tinteggiatura appartamento";
    private static final String FIND_BUTTON =
        "const button = (label) => Array.from(document.querySelectorAll('button')).find("
            + "element => !element.disabled && element.getClientRects().length && "
            + "(element.querySelector('strong') ?? element).textContent.trim() === label);";

    @Test
    public void firstLaunchSavesTwoDraftsWithoutNetwork() throws Exception {
        assertAirplaneMode();
        try (ActivityScenario<MainActivity> app = ActivityScenario.launch(MainActivity.class)) {
            await(app, "Wait for an empty offline home", "!!document.querySelector('.feature.empty')");
            saveDraft(app, "A corpo", FLAT);
            saveDraft(app, "Per ambienti", ROOMS);
            await(app, "Both drafts appear in Lavori", "document.querySelector('main').textContent.includes("
                + JSONObject.quote(FLAT) + ") && document.querySelector('main').textContent.includes("
                + JSONObject.quote(ROOMS) + ")");
        }
    }

    @Test
    public void reopensBothDraftsInNewProcessWithoutNetwork() throws Exception {
        assertAirplaneMode();
        try (ActivityScenario<MainActivity> app = ActivityScenario.launch(MainActivity.class)) {
            await(app, "Wait for the offline home with restored drafts", "!!button('Riprendi bozza')");
            click(app, "Riprendi bozza");
            verifyDraft(app, ROOMS, "Per ambienti");
            click(app, "← Lavori");
            click(app, FLAT);
            verifyDraft(app, FLAT, "A corpo");
        }
    }

    private void saveDraft(ActivityScenario<MainActivity> app, String mode, String title) throws Exception {
        click(app, "+ Nuovo preventivo");
        click(app, mode);
        await(app, "Enter draft title", """
            (() => {
                const input = document.getElementById('title');
                if (!input) return false;
                const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
                setValue.call(input, %s);
                input.dispatchEvent(new Event('input', { bubbles: true }));
                return true;
            })()
            """.formatted(JSONObject.quote(title)));
        verifyDraft(app, title, mode);
        click(app, "Salva bozza");
        await(app, "Wait for the IndexedDB save to be confirmed",
            "Array.from(document.querySelectorAll('[role=status]')).some("
                + "status => status.textContent.includes('Bozza salvata su questo dispositivo.'))");
        click(app, "← Lavori");
    }

    private void verifyDraft(ActivityScenario<MainActivity> app, String title, String mode) throws Exception {
        await(app, "Draft title and mode persist",
            "document.getElementById('title')?.value === " + JSONObject.quote(title)
                + " && button(" + JSONObject.quote(mode) + ")?.getAttribute('aria-pressed') === 'true'");
    }

    private void click(ActivityScenario<MainActivity> app, String label) throws Exception {
        await(app, "Click " + label, "(() => { const target = button(" + JSONObject.quote(label)
            + "); if (!target) return false; target.click(); return true; })()");
    }

    private void await(ActivityScenario<MainActivity> app, String description, String condition) throws Exception {
        String program = "(() => { " + FIND_BUTTON + " return (" + condition + "); })()";
        long deadline = SystemClock.elapsedRealtime() + 15_000;
        String result;
        do {
            result = evaluate(app, program);
            if ("true".equals(result)) return;
            Thread.sleep(100);
        } while (SystemClock.elapsedRealtime() < deadline);
        String context = evaluate(app, "JSON.stringify({ url: location.href, webViewOnline: navigator.onLine, "
            + "heading: document.querySelector('h1')?.textContent, excerpt: document.body?.innerText.slice(0, 250) })");
        assertEquals(description + " " + context, "true", result);
    }

    private String evaluate(ActivityScenario<MainActivity> app, String program) throws InterruptedException {
        LinkedBlockingQueue<String> callback = new LinkedBlockingQueue<>(1);
        app.onActivity(activity -> activity.getBridge().getWebView().evaluateJavascript(program, callback::offer));
        return callback.poll(2, TimeUnit.SECONDS);
    }

    private void assertAirplaneMode() {
        var resolver = InstrumentationRegistry.getInstrumentation().getTargetContext().getContentResolver();
        assertEquals("Run with network disabled on the test emulator", 1,
            Settings.Global.getInt(resolver, Settings.Global.AIRPLANE_MODE_ON, 0));
    }
}
