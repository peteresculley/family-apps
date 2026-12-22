package family.apps.location;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import com.google.android.gms.location.ActivityTransition;
import com.google.android.gms.location.ActivityTransitionEvent;
import com.google.android.gms.location.ActivityTransitionResult;
import com.google.android.gms.location.DetectedActivity;
import com.google.android.gms.location.Geofence;
import com.google.android.gms.location.GeofencingEvent;
import com.google.android.gms.location.LocationResult;

/** What Play services hands us by PendingIntent (Tracker.pending): fixes, moving/still, leaving the geofence. */
public class LocationReceiver extends BroadcastReceiver {

    @Override
    public void onReceive(Context context, Intent intent) {
        Context c = context.getApplicationContext();
        String action = intent.getAction();
        if (Tracker.ACTION_FIXES.equals(action)) {
            LocationResult r = LocationResult.extractResult(intent);
            if (r != null) Tracker.onFixes(c, r.getLocations());
        } else if (Tracker.ACTION_TRANSITION.equals(action)) {
            if (!ActivityTransitionResult.hasResult(intent)) return;
            ActivityTransitionResult r = ActivityTransitionResult.extractResult(intent);
            if (r == null || r.getTransitionEvents().isEmpty()) return;
            Stats.count(c, Stats.TRANSITIONS, r.getTransitionEvents().size());
            ActivityTransitionEvent last = r.getTransitionEvents().get(r.getTransitionEvents().size() - 1);
            boolean still = last.getActivityType() == DetectedActivity.STILL
                && last.getTransitionType() == ActivityTransition.ACTIVITY_TRANSITION_ENTER;
            if (still) {
                PendingResult pending = goAsync();
                Tracker.goStill(c, pending::finish);
            } else {
                Tracker.goMoving(c);
            }
        } else if (Tracker.ACTION_GEOFENCE.equals(action)) {
            GeofencingEvent e = GeofencingEvent.fromIntent(intent);
            if (e != null && !e.hasError() && e.getGeofenceTransition() == Geofence.GEOFENCE_TRANSITION_EXIT) {
                Stats.count(c, Stats.TRANSITIONS, 1);
                Tracker.goMoving(c);
            }
        }
    }
}
