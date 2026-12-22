package family.apps.location;

import android.content.Context;
import android.content.SharedPreferences;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Iterator;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * What the tracking did per day, kept on the phone for the debug screen (battery checks): fixes, uploads, heartbeats,
 * pushes, activity transitions and minutes in moving mode. The last 14 days.
 */
final class Stats {

    static final String FIXES = "fixes";
    static final String UPLOADS = "uploads";
    static final String FAILED_UPLOADS = "failedUploads";
    static final String HEARTBEATS = "heartbeats";
    static final String PUSHES = "pushes";
    static final String TRANSITIONS = "transitions";
    private static final String MOVING_MS = "movingMs";
    private static final String BATTERY = "batteryAtStart";
    private static final int DAYS = 14;

    private Stats() {}

    private static SharedPreferences prefs(Context c) {
        return c.getApplicationContext().getSharedPreferences("location_stats", Context.MODE_PRIVATE);
    }

    static synchronized void count(Context c, String field, long n) {
        SharedPreferences p = prefs(c);
        try {
            JSONObject days = new JSONObject(p.getString("days", "{}"));
            String today = LocalDate.now().toString();
            JSONObject day = days.optJSONObject(today);
            if (day == null) {
                day = new JSONObject();
                int battery = Tracker.battery(c);
                if (battery >= 0) day.put(BATTERY, battery);
                days.put(today, day);
                prune(days);
            }
            day.put(field, day.optLong(field) + n);
            p.edit().putString("days", days.toString()).apply();
        } catch (JSONException e) {
            p.edit().remove("days").apply();
        }
    }

    static void movingTime(Context c, long ms) {
        if (ms > 0) count(c, MOVING_MS, ms);
    }

    /** Newest day first, for the page; `movingNowMs` is the moving time not yet counted (moving at the moment). */
    static synchronized JSONArray list(Context c, long movingNowMs) {
        JSONArray out = new JSONArray();
        try {
            JSONObject days = new JSONObject(prefs(c).getString("days", "{}"));
            List<String> dates = new ArrayList<>();
            for (Iterator<String> it = days.keys(); it.hasNext(); ) dates.add(it.next());
            Collections.sort(dates, Collections.reverseOrder());
            String today = LocalDate.now().toString();
            for (String date : dates) {
                JSONObject d = days.getJSONObject(date);
                long moving = d.optLong(MOVING_MS) + (date.equals(today) ? movingNowMs : 0);
                out.put(new JSONObject()
                    .put("date", date)
                    .put("fixes", d.optLong(FIXES))
                    .put("uploads", d.optLong(UPLOADS))
                    .put("failedUploads", d.optLong(FAILED_UPLOADS))
                    .put("heartbeats", d.optLong(HEARTBEATS))
                    .put("pushes", d.optLong(PUSHES))
                    .put("transitions", d.optLong(TRANSITIONS))
                    .put("movingMinutes", moving / 60_000)
                    .put("batteryAtStart", d.has(BATTERY) ? d.getInt(BATTERY) : JSONObject.NULL));
            }
        } catch (JSONException e) {
            // Start again.
        }
        return out;
    }

    private static void prune(JSONObject days) {
        List<String> dates = new ArrayList<>();
        for (Iterator<String> it = days.keys(); it.hasNext(); ) dates.add(it.next());
        Collections.sort(dates);
        for (int i = 0; i < dates.size() - DAYS; i++) days.remove(dates.get(i));
    }
}
