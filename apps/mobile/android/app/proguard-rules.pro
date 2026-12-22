-keepattributes Signature,InnerClasses,EnclosingMethod,RuntimeVisibleAnnotations
-keep @androidx.annotation.Keep class * { *; }
-keepclassmembers class * {
    @androidx.annotation.Keep <fields>;
    @androidx.annotation.Keep <methods>;
}

-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keepclassmembers class * {
    @com.getcapacitor.PluginMethod <methods>;
}
-keepclassmembers class * extends com.getcapacitor.Plugin {
    @com.getcapacitor.PluginMethod <methods>;
}

-keep class com.hudson.app.** { *; }
-keep class com.getcapacitor.** { *; }
-keepclassmembers class com.hudson.app.** { *; }

-keepclassmembers class kotlin.Metadata { *; }
-dontwarn kotlin.jvm.internal.**
-dontwarn org.bouncycastle.**
