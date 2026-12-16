-- Add dropoff_arrived_at to the per-order realtime payload.
--
-- orders.dropoff_arrived_at (migrations/20261214162022_driver-delivery-
-- lifecycle-dropoff-arrival.sql) is the Delivery "Arrived at drop-off"
-- milestone. The status stays 'in_progress' for that step, so without this
-- field the Customer app's Delivery screens cannot tell a drop-off arrival
-- apart from a Driver telemetry ping on the order:<id> channel
-- (audit_reports/125).
--
-- Additive only: the function body is the live definition (last changed in
-- migrations/20261210110000_abandoned-trip-handling.sql) plus one key.
-- Channel name, event name, trigger, owner and every existing key are
-- unchanged, so Taxi's realtime handling (rideStore.applyOrderUpdate) and
-- the Driver app are unaffected.

CREATE OR REPLACE FUNCTION public.notify_order_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
BEGIN
  PERFORM realtime.publish(
    'order:' || NEW.id::text,
    'order_updated',
    jsonb_build_object(
      'id', NEW.id,
      'status', NEW.status,
      'driver_id', NEW.driver_id,
      'driver_heading', NEW.driver_heading,
      'driver_current_lat', NEW.driver_current_lat,
      'driver_current_lng', NEW.driver_current_lng,
      'estimated_arrival_minutes', NEW.estimated_arrival_minutes,
      'distance_to_pickup_km', NEW.distance_to_pickup_km,
      'trip_started_at', NEW.trip_started_at,
      'driver_arrived_at', NEW.driver_arrived_at,
      'completed_at', NEW.completed_at,
      'fare_amount', NEW.fare_amount,
      'updated_at', NEW.updated_at,
      'accepted_at', NEW.accepted_at,
      'cancelled_by', NEW.cancelled_by,
      'cancellation_reason', NEW.cancellation_reason,
      'reassignment_count', NEW.reassignment_count,
      'expired_reason', NEW.expired_reason,
      'expires_at', NEW.expires_at,
      'abandoned_at', NEW.abandoned_at,
      'dropoff_arrived_at', NEW.dropoff_arrived_at
    )
  );

  RETURN NEW;
END;
$function$;
