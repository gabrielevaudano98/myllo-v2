package it.myllo.pilot;

import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.InputStream;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class PackagedAssetsTest {
    @Test
    public void containsTheOfflineApplicationEntryPoint() throws Exception {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        try (InputStream index = app.getAssets().open("public/index.html")) {
            assertNotEquals(-1, index.read());
        }
        String[] assets = app.getAssets().list("public/assets");
        assertTrue("Bundled application assets are missing", assets != null && assets.length > 0);
    }
}
