package com.hudson.app

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import android.util.Base64
import androidx.annotation.Keep
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject
import java.math.BigInteger
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

@Keep
@CapacitorPlugin(name = "HudsonDevice")
class HudsonDevicePlugin : Plugin() {
    companion object {
        private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
        private const val SIGNING_ALIAS = "com.hudson.mobile.device.signing"
        private const val EXCHANGE_ALIAS = "com.hudson.mobile.device.exchange"
        private const val PREFS_FILE = "hudson_device_secure_prefs"
        private const val KEY_GENERATION = "generation"
        private const val KEY_STRONGBOX = "hardware_backed"
        private const val KEY_NOISE_SECRET = "noise_secret_b64"
        private const val KEY_ACCOUNT_JSON = "account_json"
        private const val PUSH_THREAD_PREFIX = "push_thread_"

        private const val HPKE_PAIRING_WELCOME_LABEL = "hudson/pairing-welcome/v1"
        private const val HPKE_DIRECTORY_KEY_LABEL = "hudson/dirkey/v1"
        private const val HPKE_DIRECTORY_SHELL_KEY_LABEL = "hudson/directory-key/v1"
        private const val HPKE_HOST_ACCOUNT_KEY_LABEL = "hudson/host-account-key/v1"
        private const val HPKE_ACCOUNT_ATTENTION_LABEL = "hudson/attention/v1"
        private const val HPKE_THREAD_KEY_LABEL = "hudson/threadkey/v1"

        private val P25519: BigInteger = BigInteger.ONE.shiftLeft(255).subtract(BigInteger.valueOf(19))
        private val A24: BigInteger = BigInteger.valueOf(121665)
        private val HPKE_VERSION = "HPKE-v1".toByteArray(Charsets.UTF_8)
        private val SUITE_KEM_P256 = byteArrayOf(0x4B, 0x45, 0x4D, 0x00, 0x10)
        private val SUITE_HPKE_P256_AES256 = byteArrayOf(
            0x48, 0x50, 0x4B, 0x45, 0x00, 0x10, 0x00, 0x01, 0x00, 0x02
        )
    }

    private data class HpkeWrap(
        val address: ByteArray,
        val encapsulated: ByteArray,
        val ciphertext: ByteArray
    )

    private fun securePrefs() = EncryptedSharedPreferences.create(
        context,
        PREFS_FILE,
        MasterKey.Builder(context)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .setRequestStrongBoxBacked(isStrongBoxSupported(context))
            .build(),
        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
    )

    private fun isStrongBoxSupported(ctx: Context): Boolean {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.P &&
            ctx.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)
    }

    private fun generateEcKeyInKeystore(alias: String, purposes: Int): Boolean {
        val store = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        if (store.containsAlias(alias)) {
            store.deleteEntry(alias)
        }
        val generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, KEYSTORE_PROVIDER)
        val buildSpec: (Boolean) -> KeyGenParameterSpec = { strongBox ->
            val builder = KeyGenParameterSpec.Builder(alias, purposes)
                .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && strongBox) {
                builder.setIsStrongBoxBacked(true)
            }
            builder.build()
        }
        return if (isStrongBoxSupported(context)) {
            try {
                generator.initialize(buildSpec(true))
                generator.generateKeyPair()
                true
            } catch (_: StrongBoxUnavailableException) {
                generator.initialize(buildSpec(false))
                generator.generateKeyPair()
                false
            }
        } else {
            generator.initialize(buildSpec(false))
            generator.generateKeyPair()
            false
        }
    }

    private fun requireEnrolledGeneration(call: PluginCall): Boolean {
        val prefs = securePrefs()
        val expected = call.getString("generation")
        val stored = prefs.getString(KEY_GENERATION, null)
        if (expected.isNullOrBlank() || expected != stored) {
            call.reject("The enrolled device has changed")
            return false
        }
        return true
    }

    @PluginMethod
    fun state(call: PluginCall) {
        val prefs = securePrefs()
        val generation = prefs.getString(KEY_GENERATION, null)
        if (generation == null) {
            call.resolve(JSObject())
            return
        }
        val out = JSObject().apply {
            put("generation", generation)
            put("hardwareBacked", prefs.getBoolean(KEY_STRONGBOX, false))
        }
        val accountRaw = prefs.getString(KEY_ACCOUNT_JSON, null)
        if (accountRaw != null) {
            out.put("account", JSObject(accountRaw))
        }
        call.resolve(out)
    }

    @PluginMethod
    fun prepare(call: PluginCall) {
        val prefs = securePrefs()
        if (prefs.getString(KEY_ACCOUNT_JSON, null) != null) {
            call.reject("Sign out of this device before pairing again")
            return
        }
        val strongBoxSigning = generateEcKeyInKeystore(
            SIGNING_ALIAS,
            KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY
        )
        generateEcKeyInKeystore(EXCHANGE_ALIAS, KeyProperties.PURPOSE_AGREE_KEY)
        val generation = UUID.randomUUID().toString()
        val noiseBytes = ByteArray(32).also { SecureRandom().nextBytes(it) }
        prefs.edit()
            .putString(KEY_GENERATION, generation)
            .putBoolean(KEY_STRONGBOX, strongBoxSigning)
            .putString(KEY_NOISE_SECRET, Base64.encodeToString(noiseBytes, Base64.NO_WRAP))
            .remove(KEY_ACCOUNT_JSON)
            .apply()
        call.resolve(
            JSObject().apply {
                put("generation", generation)
                put("hardwareBacked", strongBoxSigning)
            }
        )
    }

    @PluginMethod
    fun commit(call: PluginCall) {
        if (!requireEnrolledGeneration(call)) return
        val account = call.getObject("account") ?: run {
            call.reject("Missing account record")
            return
        }
        securePrefs().edit().putString(KEY_ACCOUNT_JSON, account.toString()).apply()
        call.resolve(JSObject())
    }

    @PluginMethod
    fun clear(call: PluginCall) {
        val prefs = securePrefs()
        val stored = prefs.getString(KEY_GENERATION, null)
        if (stored != null && call.getString("generation") != stored) {
            call.reject("The enrolled device has changed")
            return
        }
        val store = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        listOf(SIGNING_ALIAS, EXCHANGE_ALIAS).forEach { alias ->
            if (store.containsAlias(alias)) store.deleteEntry(alias)
        }
        prefs.edit().clear().apply()
        call.resolve(JSObject())
    }

    @PluginMethod
    fun publicKeys(call: PluginCall) {
        if (!requireEnrolledGeneration(call)) return
        val prefs = securePrefs()
        val store = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        val sigKey = store.getCertificate(SIGNING_ALIAS)?.publicKey as? ECPublicKey
        val kxKey = store.getCertificate(EXCHANGE_ALIAS)?.publicKey as? ECPublicKey
        val noiseRaw = prefs.getString(KEY_NOISE_SECRET, null)
        if (sigKey == null || kxKey == null || noiseRaw == null) {
            call.reject("Device keys not initialized")
            return
        }
        val scalar = Base64.decode(noiseRaw, Base64.NO_WRAP)
        val noisePub = x25519BasePointMultiply(scalar)
        call.resolve(
            JSObject().apply {
                put("sig", encodeEcPoint(sigKey))
                put("kx", encodeEcPoint(kxKey))
                put("nx", toBase64Url(noisePub))
                put("hardwareBacked", prefs.getBoolean(KEY_STRONGBOX, false))
            }
        )
    }

    @PluginMethod
    fun sign(call: PluginCall) {
        if (!requireEnrolledGeneration(call)) return
        val bytesB64 = call.getString("bytes") ?: run {
            call.reject("Missing signing bytes")
            return
        }
        val payload = Base64.decode(bytesB64, Base64.DEFAULT)
        val store = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        val privateKey = store.getKey(SIGNING_ALIAS, null) as? PrivateKey ?: run {
            call.reject("Missing Keystore signing key")
            return
        }
        val sig = Signature.getInstance("SHA256withECDSA")
        sig.initSign(privateKey)
        sig.update(payload)
        call.resolve(JSObject().apply { put("bytes", Base64.encodeToString(sig.sign(), Base64.NO_WRAP)) })
    }

    @PluginMethod
    fun agreeNoise(call: PluginCall) {
        if (!requireEnrolledGeneration(call)) return
        val prefs = securePrefs()
        val noiseRaw = prefs.getString(KEY_NOISE_SECRET, null) ?: run {
            call.reject("Missing Noise key")
            return
        }
        val peerB64 = call.getString("peer") ?: run {
            call.reject("Missing peer public key")
            return
        }
        val peerBytes = Base64.decode(peerB64, Base64.DEFAULT)
        if (peerBytes.size != 32) {
            call.reject("Invalid Noise peer public key")
            return
        }
        val scalar = Base64.decode(noiseRaw, Base64.NO_WRAP)
        val shared = x25519Agree(scalar, peerBytes)
        if (shared.all { it == 0.toByte() }) {
            call.reject("Invalid X25519 shared secret")
            return
        }
        call.resolve(JSObject().apply { put("bytes", Base64.encodeToString(shared, Base64.NO_WRAP)) })
    }

    @PluginMethod
    fun pairingWelcome(call: PluginCall) {
        executeCrypto(call) {
            val plaintext = openHpkeWrap(requireWrap(call, "wrap"), HPKE_PAIRING_WELCOME_LABEL)
            JSObject().apply { put("bytes", Base64.encodeToString(plaintext, Base64.NO_WRAP)) }
        }
    }

    @PluginMethod
    fun validateDirectory(call: PluginCall) {
        executeCrypto(call) {
            openHpkeWrap(requireWrap(call, "wrap"), HPKE_DIRECTORY_KEY_LABEL)
            JSObject()
        }
    }

    @PluginMethod
    fun openDirectoryKey(call: PluginCall) {
        executeCrypto(call) {
            val key = openHpkeWrap(requireWrap(call, "wrap"), HPKE_DIRECTORY_SHELL_KEY_LABEL)
            if (key.size != 32) throw IllegalArgumentException("Invalid directory key size")
            JSObject().apply { put("bytes", Base64.encodeToString(key, Base64.NO_WRAP)) }
        }
    }

    @PluginMethod
    fun openHostObject(call: PluginCall) {
        executeCrypto(call) {
            val keyBytes = openHpkeWrap(requireWrap(call, "wrap"), HPKE_HOST_ACCOUNT_KEY_LABEL)
            val plaintext = openAead(keyBytes, decodeBytes(call, "associatedData"), decodeBytes(call, "ciphertext"))
            JSObject().apply { put("bytes", Base64.encodeToString(plaintext, Base64.NO_WRAP)) }
        }
    }

    @PluginMethod
    fun openAccountAttention(call: PluginCall) {
        executeCrypto(call) {
            val keyBytes = openHpkeWrap(requireWrap(call, "directory"), HPKE_ACCOUNT_ATTENTION_LABEL)
            val plaintext = openAead(keyBytes, decodeBytes(call, "associatedData"), decodeBytes(call, "ciphertext"))
            JSObject().apply { put("bytes", Base64.encodeToString(plaintext, Base64.NO_WRAP)) }
        }
    }

    @PluginMethod
    fun openThreadObject(call: PluginCall) {
        executeCrypto(call) {
            openHpkeWrap(requireWrap(call, "directory"), HPKE_DIRECTORY_KEY_LABEL)
            val threadKey = openHpkeWrap(requireWrap(call, "thread"), HPKE_THREAD_KEY_LABEL)
            val plaintext = openAead(threadKey, decodeBytes(call, "associatedData"), decodeBytes(call, "ciphertext"))
            JSObject().apply { put("bytes", Base64.encodeToString(plaintext, Base64.NO_WRAP)) }
        }
    }

    @PluginMethod
    fun rememberPushThread(call: PluginCall) {
        executeCrypto(call) {
            val prefs = securePrefs()
            val thread = call.getString("thread")?.takeIf { it.startsWith("thr_") }
                ?: throw IllegalArgumentException("Invalid thread")
            val title = call.getString("title") ?: throw IllegalArgumentException("Missing title")
            val accountRaw = prefs.getString(KEY_ACCOUNT_JSON, null)
                ?: throw IllegalArgumentException("Missing account")
            val accountId = JSONObject(accountRaw).getString("account")
            val threadKey = openHpkeWrap(requireWrap(call, "threadKey"), HPKE_THREAD_KEY_LABEL)
            prefs.edit().putString(
                "$PUSH_THREAD_PREFIX$thread",
                JSONObject().apply {
                    put("account", accountId)
                    put("thread", thread)
                    put("title", title)
                    put("material", Base64.encodeToString(threadKey, Base64.NO_WRAP))
                }.toString()
            ).apply()
            JSObject()
        }
    }

    @PluginMethod
    fun forgetPushThread(call: PluginCall) {
        if (!requireEnrolledGeneration(call)) return
        val thread = call.getString("thread")?.takeIf { it.startsWith("thr_") } ?: run {
            call.reject("Invalid thread identifier")
            return
        }
        securePrefs().edit().remove("$PUSH_THREAD_PREFIX$thread").apply()
        call.resolve(JSObject())
    }

    private inline fun executeCrypto(call: PluginCall, block: () -> JSObject) {
        if (!requireEnrolledGeneration(call)) return
        try {
            call.resolve(block())
        } catch (err: Exception) {
            call.reject(err.message ?: "The device could not perform this key operation")
        }
    }

    private fun requireWrap(call: PluginCall, key: String): HpkeWrap {
        val obj = call.getObject(key) ?: throw IllegalArgumentException("Missing wrap $key")
        val addressRaw = obj.getString("address")
        val encRaw = obj.getString("enc")
        val ctRaw = obj.getString("ciphertext")
        return HpkeWrap(
            address = Base64.decode(addressRaw, Base64.DEFAULT),
            encapsulated = Base64.decode(encRaw, Base64.DEFAULT),
            ciphertext = Base64.decode(ctRaw, Base64.DEFAULT)
        )
    }

    private fun decodeBytes(call: PluginCall, key: String): ByteArray {
        val raw = call.getString(key) ?: throw IllegalArgumentException("Missing $key")
        return Base64.decode(raw, Base64.DEFAULT)
    }

    private fun openHpkeWrap(wrap: HpkeWrap, label: String): ByteArray {
        if (wrap.encapsulated.size != 65 || wrap.encapsulated[0] != 0x04.toByte()) {
            throw IllegalArgumentException("Invalid P-256 encapsulated key")
        }
        val store = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        val recipientPrivate = store.getKey(EXCHANGE_ALIAS, null) as? PrivateKey
            ?: throw IllegalStateException("Missing Keystore exchange key")
        val recipientPublic = store.getCertificate(EXCHANGE_ALIAS)?.publicKey as? ECPublicKey
            ?: throw IllegalStateException("Missing Keystore exchange public key")

        val peerX = BigInteger(1, wrap.encapsulated.copyOfRange(1, 33))
        val peerY = BigInteger(1, wrap.encapsulated.copyOfRange(33, 65))
        val peerPubSpec = ECPublicKeySpec(ECPoint(peerX, peerY), recipientPublic.params)
        val peerPub = KeyFactory.getInstance("EC").generatePublic(peerPubSpec)

        val agreement = KeyAgreement.getInstance("ECDH", KEYSTORE_PROVIDER)
        agreement.init(recipientPrivate)
        agreement.doPhase(peerPub, true)
        val dh = agreement.generateSecret()

        val pkRm = byteArrayOf(0x04) +
            toUnsigned32(recipientPublic.w.affineX) +
            toUnsigned32(recipientPublic.w.affineY)
        val kemContext = wrap.encapsulated + pkRm
        val eaePrk = labeledExtract(ByteArray(0), "eae_prk".toByteArray(Charsets.UTF_8), dh, SUITE_KEM_P256)
        val sharedSecret = labeledExpand(eaePrk, "shared_secret".toByteArray(Charsets.UTF_8), kemContext, 32, SUITE_KEM_P256)

        val pskIdHash = labeledExtract(ByteArray(0), "psk_id_hash".toByteArray(Charsets.UTF_8), ByteArray(0), SUITE_HPKE_P256_AES256)
        val infoHash = labeledExtract(ByteArray(0), "info_hash".toByteArray(Charsets.UTF_8), label.toByteArray(Charsets.UTF_8), SUITE_HPKE_P256_AES256)
        val ksContext = byteArrayOf(0x00) + pskIdHash + infoHash
        val secret = labeledExtract(sharedSecret, "secret".toByteArray(Charsets.UTF_8), ByteArray(0), SUITE_HPKE_P256_AES256)
        val aeadKey = labeledExpand(secret, "key".toByteArray(Charsets.UTF_8), ksContext, 32, SUITE_HPKE_P256_AES256)
        val baseNonce = labeledExpand(secret, "base_nonce".toByteArray(Charsets.UTF_8), ksContext, 12, SUITE_HPKE_P256_AES256)

        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(aeadKey, "AES"), GCMParameterSpec(128, baseNonce))
        cipher.updateAAD(wrap.address)
        return cipher.doFinal(wrap.ciphertext)
    }

    private fun openAead(keyBytes: ByteArray, associatedData: ByteArray, ciphertext: ByteArray): ByteArray {
        if (keyBytes.size != 32 || ciphertext.size < 28) {
            throw IllegalArgumentException("Invalid AES-GCM payload")
        }
        val nonce = ciphertext.copyOfRange(0, 12)
        val sealed = ciphertext.copyOfRange(12, ciphertext.size)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(keyBytes, "AES"), GCMParameterSpec(128, nonce))
        cipher.updateAAD(associatedData)
        return cipher.doFinal(sealed)
    }

    private fun hmacSha256(key: ByteArray, data: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(if (key.isEmpty()) ByteArray(32) else key, "HmacSHA256"))
        return mac.doFinal(data)
    }

    private fun labeledExtract(salt: ByteArray, label: ByteArray, ikm: ByteArray, suiteId: ByteArray): ByteArray {
        return hmacSha256(salt, HPKE_VERSION + suiteId + label + ikm)
    }

    private fun labeledExpand(
        prk: ByteArray,
        label: ByteArray,
        info: ByteArray,
        length: Int,
        suiteId: ByteArray
    ): ByteArray {
        val lenBytes = ByteBuffer.allocate(2).order(ByteOrder.BIG_ENDIAN).putShort(length.toShort()).array()
        val labeledInfo = lenBytes + HPKE_VERSION + suiteId + label + info
        val out = ByteArray(length)
        var t = ByteArray(0)
        var offset = 0
        var counter = 1
        while (offset < length) {
            t = hmacSha256(prk, t + labeledInfo + byteArrayOf(counter.toByte()))
            val take = minOf(t.size, length - offset)
            System.arraycopy(t, 0, out, offset, take)
            offset += take
            counter += 1
        }
        return out
    }

    private fun x25519BasePointMultiply(scalar: ByteArray): ByteArray {
        val baseU = ByteArray(32).apply { this[0] = 9 }
        return x25519Agree(scalar, baseU)
    }

    private fun x25519Agree(scalar: ByteArray, peerPublic: ByteArray): ByteArray {
        val k = scalar.copyOf(32)
        k[0] = (k[0].toInt() and 248).toByte()
        k[31] = ((k[31].toInt() and 127) or 64).toByte()
        val uBytes = peerPublic.copyOf(32)
        uBytes[31] = (uBytes[31].toInt() and 127).toByte()
        val u = decodeLittleEndian(uBytes).mod(P25519)

        var x2 = BigInteger.ONE
        var z2 = BigInteger.ZERO
        var x3 = u
        var z3 = BigInteger.ONE
        var swap = 0

        for (t in 254 downTo 0) {
            val kt = ((k[t / 8].toInt() ushr (t % 8)) and 1)
            swap = swap xor kt
            if (swap != 0) {
                val tx = x2; x2 = x3; x3 = tx
                val tz = z2; z2 = z3; z3 = tz
            }
            swap = kt
            val a = x2.add(z2).mod(P25519)
            val aa = a.multiply(a).mod(P25519)
            val b = x2.subtract(z2).mod(P25519)
            val bb = b.multiply(b).mod(P25519)
            val e = aa.subtract(bb).mod(P25519)
            val c = x3.add(z3).mod(P25519)
            val d = x3.subtract(z3).mod(P25519)
            val da = d.multiply(a).mod(P25519)
            val cb = c.multiply(b).mod(P25519)
            val daPlusCb = da.add(cb).mod(P25519)
            val daMinusCb = da.subtract(cb).mod(P25519)
            x3 = daPlusCb.multiply(daPlusCb).mod(P25519)
            z3 = u.multiply(daMinusCb.multiply(daMinusCb).mod(P25519)).mod(P25519)
            x2 = aa.multiply(bb).mod(P25519)
            z2 = e.multiply(aa.add(A24.multiply(e).mod(P25519)).mod(P25519)).mod(P25519)
        }
        if (swap != 0) {
            val tx = x2; x2 = x3; x3 = tx
            val tz = z2; z2 = z3; z3 = tz
        }
        val res = x2.multiply(z2.modInverse(P25519)).mod(P25519)
        return encodeLittleEndian(res)
    }

    private fun decodeLittleEndian(bytes: ByteArray): BigInteger {
        val be = ByteArray(bytes.size)
        for (i in bytes.indices) be[bytes.size - 1 - i] = bytes[i]
        return BigInteger(1, be)
    }

    private fun encodeLittleEndian(value: BigInteger): ByteArray {
        val be = value.toByteArray()
        val out = ByteArray(32)
        val count = minOf(32, be.size)
        for (i in 0 until count) {
            out[i] = be[be.size - 1 - i]
        }
        return out
    }

    private fun encodeEcPoint(key: ECPublicKey): JSObject {
        val xBytes = toUnsigned32(key.w.affineX)
        val yBytes = toUnsigned32(key.w.affineY)
        return JSObject().apply {
            put("crv", "P-256")
            put("kty", "EC")
            put("x", toBase64Url(xBytes))
            put("y", toBase64Url(yBytes))
        }
    }

    private fun toUnsigned32(value: BigInteger): ByteArray {
        val raw = value.toByteArray()
        if (raw.size == 32) return raw
        val out = ByteArray(32)
        if (raw.size > 32) {
            System.arraycopy(raw, raw.size - 32, out, 0, 32)
        } else {
            System.arraycopy(raw, 0, out, 32 - raw.size, raw.size)
        }
        return out
    }

    private fun toBase64Url(bytes: ByteArray): String =
        Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
}
