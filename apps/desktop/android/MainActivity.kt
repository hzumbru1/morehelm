// Copied over the generated activity by .github/workflows/android.yml.
package dev.morehelm.android

import android.graphics.Color
import android.os.Bundle
import android.view.View
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    // Keep the page clear of the status bar, navigation bar, cutout and keyboard.
    // Not every WebView reports these to CSS env(), so pad the view itself.
    val root = findViewById<View>(android.R.id.content)
    root.setBackgroundColor(Color.rgb(0x16, 0x16, 0x16))
    val controller = WindowCompat.getInsetsController(window, root)
    controller.isAppearanceLightStatusBars = false
    controller.isAppearanceLightNavigationBars = false
    ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
      val edges = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or
          WindowInsetsCompat.Type.displayCutout() or
          WindowInsetsCompat.Type.ime()
      )
      view.setPadding(edges.left, edges.top, edges.right, edges.bottom)
      WindowInsetsCompat.CONSUMED
    }
  }
}
