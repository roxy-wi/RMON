/* Event examples and editor validation share the public version 1 contract. */
window.RmonClientContract = (() => {
    'use strict';
    const standard = ['environment', 'platform', 'app_version', 'country', 'network_type'];
    const identifier = /^[a-z][a-z0-9_.]{0,63}$/;
    const safe = Number.MAX_SAFE_INTEGER;
    function fail() { throw new Error('invalid_definition'); }
    function number(value) {
        if (value === '' || value === null || value === undefined) return null;
        const result = Number(value);
        if (!Number.isFinite(result) || Math.abs(result) > safe) fail();
        return result;
    }
    function validate(definition) {
        if (!definition.has_outcome && !definition.duration && !Object.keys(definition.metrics).length) fail();
        if (Object.keys(definition.metrics).length > 20 || Object.keys(definition.context).length > 11) fail();
        for (const fields of [definition.metrics, definition.context]) {
            for (const name of Object.keys(fields)) {
                if (!identifier.test(name) || standard.includes(name) || name === 'duration_ms') fail();
            }
        }
        const metrics = {...definition.metrics};
        if (definition.duration) {
            if (definition.duration.minimum === null || definition.duration.minimum < 0) fail();
            metrics.duration_ms = definition.duration;
        }
        for (const metric of Object.values(metrics)) {
            if (!metric.label.trim() || !metric.unit.trim()) fail();
            const min = metric.minimum ?? -safe, max = metric.maximum ?? safe;
            if (min > max || metric.type === 'integer' && Math.ceil(min) > Math.floor(max)) fail();
        }
        if (definition.primary_metric && !Object.hasOwn(metrics, definition.primary_metric)) fail();
        let filterable = 0;
        for (const field of Object.values(definition.context)) {
            if (!field.label.trim()) fail();
            if (field.filterable) filterable++;
            if (field.type === 'enum' && (!field.values.length || field.values.length > 50 ||
                field.values.some(value => !value || value.length > 128) || new Set(field.values).size !== field.values.length)) fail();
        }
        if (filterable > 2) fail();
        return definition;
    }
    function measurement(metric, fallback) {
        let min = metric.minimum ?? -safe, max = metric.maximum ?? safe;
        if (metric.type === 'integer') { min = Math.ceil(min); max = Math.floor(max); }
        return Math.max(min, Math.min(max, fallback));
    }
    function example(definition, code, version, environment = 'production', platform = 'browser') {
        const value = {event_id: window.crypto?.randomUUID?.() || '00000000-0000-4000-8000-000000000001',
            check: code, definition_version: version, observed_at: new Date().toISOString()};
        if (definition.has_outcome) value.status = 'ok';
        if (definition.duration) value.duration_ms = measurement(definition.duration, 120);
        value.metrics = Object.fromEntries(Object.entries(definition.metrics).map(([name, metric]) => [name, measurement(metric, 1)]));
        value.context = {environment, platform};
        for (const [name, field] of Object.entries(definition.context)) {
            value.context[name] = field.type === 'boolean' ? false : field.type === 'enum' ? field.values[0] : 'example';
        }
        return value;
    }
    function endpoint(value) {
        try {
            const url = new URL(value);
            return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.hash;
        } catch (_) { return false; }
    }
    // Safe inside an inline script, including user-entered URLs and labels.
    const literal = value => JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
    function snippet(format, url, key, event, {preset = '', target = ''} = {}) {
        const batch = {schema_version: 1, project_key: key, events: [event]};
        if (format === 'json') return JSON.stringify(batch, null, 2);
        if (format === 'dotnet') return `// .NET 8+. ${preset ? 'Collects real measurements.' : "Replace the example measurements with your operation's values."}
// Call SendObservationAsync independently of the operation being measured.
using System.Net.Http;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;

public static class RmonTelemetry
{
    private static readonly HttpClient Client = new(new HttpClientHandler { AllowAutoRedirect = false })
        { Timeout = System.Threading.Timeout.InfiniteTimeSpan };

    public static async Task<bool> SendObservationAsync(${preset === 'operation' ? 'double durationMs, bool success, ' : ''}CancellationToken cancellation = default)
    {
        var batch = JsonNode.Parse(${JSON.stringify(JSON.stringify(batch))})!;
        var observation = batch["events"]![0]!;
${preset === 'http_reachability' ? `        var clock = System.Diagnostics.Stopwatch.StartNew();
        using (var probeTimeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation))
        {
            probeTimeout.CancelAfter(System.TimeSpan.FromSeconds(5));
            try
            {
                using var probe = new HttpRequestMessage(HttpMethod.Head, ${JSON.stringify(target)});
                using var response = await Client.SendAsync(probe, HttpCompletionOption.ResponseHeadersRead, probeTimeout.Token);
                observation["metrics"]!["http_status"] = (int)response.StatusCode;
                observation["status"] = response.IsSuccessStatusCode ? "ok" : "error";
                if (!response.IsSuccessStatusCode) observation["error"] = new JsonObject { ["code"] = "http_" + (int)response.StatusCode };
            }
            catch (HttpRequestException) { observation["status"] = "error"; observation["error"] = new JsonObject { ["code"] = "network_error" }; }
            catch (System.OperationCanceledException)
            {
                if (cancellation.IsCancellationRequested) return false;
                observation["status"] = "error"; observation["error"] = new JsonObject { ["code"] = "timeout" };
            }
        }
        observation["duration_ms"] = clock.Elapsed.TotalMilliseconds;
` : preset === 'operation' ? `        if (!double.IsFinite(durationMs) || durationMs < 0) throw new System.ArgumentOutOfRangeException(nameof(durationMs));
        observation["duration_ms"] = durationMs;
        observation["status"] = success ? "ok" : "error";
        if (!success) observation["error"] = new JsonObject { ["code"] = "operation_failed" };
` : ''}        observation["event_id"] = System.Guid.NewGuid().ToString();
        observation["observed_at"] = System.DateTimeOffset.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.ffffff'Z'", System.Globalization.CultureInfo.InvariantCulture);
        var body = batch.ToJsonString(); // Keep identical bytes and event_id for retries.
        for (var attempt = 0; attempt < 4; attempt++)
        {
            if (cancellation.IsCancellationRequested) return false;
            var wait = System.TimeSpan.FromSeconds(1 << attempt);
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
            timeout.CancelAfter(System.TimeSpan.FromSeconds(5));
            try
            {
                using var content = new StringContent(body, Encoding.UTF8, "application/json");
                using var response = await Client.PostAsync(${JSON.stringify(url)}, content, timeout.Token);
                var status = (int)response.StatusCode;
                if (status is 200 or 202) return true;
                if (status != 429 && status < 500) return false;
                var retry = response.Headers.RetryAfter?.Delta;
                if (retry.HasValue) wait = System.TimeSpan.FromSeconds(System.Math.Clamp(retry.Value.TotalSeconds, 0, 30));
            }
            catch (HttpRequestException) { /* Retry a network failure. */ }
            catch (System.OperationCanceledException)
            {
                if (cancellation.IsCancellationRequested) return false;
            }
            if (attempt < 3)
            {
                try { await Task.Delay(wait + System.TimeSpan.FromMilliseconds(System.Random.Shared.Next(500)), cancellation); }
                catch (System.OperationCanceledException) { return false; }
            }
        }
        return false;
    }
}`;
        if (format === 'android') return `// Android Java. Add android.permission.INTERNET to AndroidManifest.xml.
// Call from a worker thread, never the UI thread. Use an HTTPS endpoint.
// ${preset ? 'Collect real measurements; check the returned delivery result.' : "Replace example measurements with your operation's values before sending."}
import org.json.JSONObject;
import org.json.JSONException;
import java.net.HttpURLConnection;
import java.net.URL;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;
import java.util.UUID;

public final class RmonTelemetry {
    public static boolean sendObservation(${preset === 'operation' ? 'double durationMs, boolean success' : ''}) throws JSONException {
        JSONObject batch = new JSONObject(${JSON.stringify(JSON.stringify(batch))});
        JSONObject observation = batch.getJSONArray("events").getJSONObject(0);
${preset === 'http_reachability' ? `        long start = System.nanoTime();
        HttpURLConnection probe = null;
        try {
            probe = (HttpURLConnection) new URL(${JSON.stringify(target)}).openConnection();
            probe.setConnectTimeout(5000);
            probe.setReadTimeout(5000);
            probe.setInstanceFollowRedirects(false);
            probe.setUseCaches(false);
            probe.setRequestMethod("HEAD");
            int status = probe.getResponseCode();
            observation.getJSONObject("metrics").put("http_status", status);
            observation.put("status", status >= 200 && status < 300 ? "ok" : "error");
            if (status < 200 || status >= 300) observation.put("error", new JSONObject().put("code", "http_" + status));
        } catch (java.net.SocketTimeoutException error) {
            observation.put("status", "error"); observation.put("error", new JSONObject().put("code", "timeout"));
        } catch (IOException error) {
            observation.put("status", "error"); observation.put("error", new JSONObject().put("code", "network_error"));
        } finally { if (probe != null) probe.disconnect(); }
        observation.put("duration_ms", (System.nanoTime() - start) / 1000000.0);
` : preset === 'operation' ? `        if (Double.isNaN(durationMs) || Double.isInfinite(durationMs) || durationMs < 0) throw new IllegalArgumentException("durationMs must be finite and non-negative");
        observation.put("duration_ms", durationMs);
        observation.put("status", success ? "ok" : "error");
        if (!success) observation.put("error", new JSONObject().put("code", "operation_failed"));
` : ''}        observation.put("event_id", UUID.randomUUID().toString());
        SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.ROOT);
        format.setTimeZone(TimeZone.getTimeZone("UTC"));
        observation.put("observed_at", format.format(new Date()));
        byte[] body = batch.toString().getBytes(StandardCharsets.UTF_8);
        for (int attempt = 0; attempt < 4; attempt++) {
            if (Thread.currentThread().isInterrupted()) return false;
            HttpURLConnection connection = null;
            long wait = (1L << attempt) * 1000;
            try {
                connection = (HttpURLConnection) new URL(${JSON.stringify(url)}).openConnection();
                connection.setConnectTimeout(5000);
                connection.setReadTimeout(5000);
                connection.setInstanceFollowRedirects(false);
                connection.setRequestMethod("POST");
                connection.setRequestProperty("Content-Type", "application/json");
                connection.setDoOutput(true);
                connection.setFixedLengthStreamingMode(body.length);
                try (OutputStream output = connection.getOutputStream()) { output.write(body); }
                int status = connection.getResponseCode();
                if (status == 200 || status == 202) return true;
                if (status != 429 && status < 500) return false;
                String retry = connection.getHeaderField("Retry-After");
                if (retry != null && retry.matches("[0-9]{1,10}")) {
                    wait = Math.min(30000, Long.parseLong(retry) * 1000);
                }
            } catch (IOException error) {
                // Retry the same body and event_id after network failures.
            } finally {
                if (connection != null) connection.disconnect();
            }
            if (attempt < 3) {
                try { Thread.sleep(wait + (long) (Math.random() * 500)); }
                catch (InterruptedException error) { Thread.currentThread().interrupt(); return false; }
            }
        }
        return false;
    }
}`;
        // Single-quote shell literals, including arbitrary custom context values.
        const quote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";
        if (format === 'curl') return `curl --fail-with-body --connect-timeout 5 --max-time 10 \\\n  --retry 3 --retry-delay 2 --retry-max-time 60 \\\n  -H 'Content-Type: application/json' \\\n  --data-raw ${quote(JSON.stringify(batch))} \\\n  ${quote(url)}`;
        return `// Replace example values with the measured operation's values.
const event = ${literal(event)};
event.event_id = crypto.randomUUID();
event.observed_at = new Date().toISOString();
// The source page excludes query parameters and fragments.
const pageUrl = location.origin + location.pathname;
if (pageUrl.length <= 2048) event.page_url = pageUrl;
${browserSender(url, key)}
// Delivery runs independently of the measured operation.
sendObservation(event).then(result => console.info('RMON delivery:', result))
  .catch(error => console.warn('RMON delivery failed:', error.name));`;
    }
    function browserSender(url, key) {
        return `async function sendObservation(event) {
  const body = JSON.stringify({schema_version: 1, project_key: ${literal(key)}, events: [event]});
  for (let attempt = 0; attempt < 4; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    let retryAfter = 0;
    try {
      const response = await fetch(${literal(url)}, {
        method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
        headers: {'Content-Type': 'application/json'},
        body, signal: controller.signal
      });
      if (response.status === 200 || response.status === 202) return {accepted: true};
      if (response.status !== 429 && response.status < 500) return {accepted: false, status: response.status};
      const seconds = Number(response.headers.get('Retry-After'));
      if (Number.isFinite(seconds)) retryAfter = Math.min(30000, Math.max(0, seconds * 1000));
    } catch (error) {
      if (!(error instanceof TypeError) && error.name !== 'AbortError') throw error;
      // Network failures retry the same body and event_id.
    } finally {
      clearTimeout(timeout);
    }
    if (attempt < 3) await new Promise(resolve => setTimeout(resolve,
      Math.max(retryAfter, 1000 * 2 ** attempt) + Math.random() * 500));
  }
  return {accepted: false, reason: 'retry_limit'};
}`;
    }
    return {standard, identifier, number, validate, example, endpoint, snippet, literal, browserSender};
})();
