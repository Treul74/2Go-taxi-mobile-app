-- Phase 1A follow-up: enforce update_driver_location() as the only way to SET a
-- driver location.
--
-- The REVOKE UPDATE (current_lat, ...) in 20261210043853 has no effect here:
-- 'authenticated' holds table-level UPDATE on public.drivers, which column-level
-- revokes don't narrow. As with the order security guard, a trigger enforces it
-- instead, and keeps working if the platform re-grants table privileges.
--
-- Direct client writes (current_user = 'authenticated', not an approved admin)
-- may only CLEAR location columns (as clear_driver_location_when_unavailable
-- does when going offline), never set them. update_driver_location() is
-- SECURITY DEFINER, so it runs as the owner and is not restricted.

CREATE OR REPLACE FUNCTION public.guard_driver_location_columns()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user <> 'authenticated' OR public.is_admin() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.current_lat := NULL;
    NEW.current_lng := NULL;
    NEW.location_updated_at := NULL;
    NEW.location_captured_at := NULL;
    RETURN NEW;
  END IF;

  IF (NEW.current_lat IS NOT NULL AND NEW.current_lat IS DISTINCT FROM OLD.current_lat)
     OR (NEW.current_lng IS NOT NULL AND NEW.current_lng IS DISTINCT FROM OLD.current_lng)
     OR (NEW.location_updated_at IS NOT NULL AND NEW.location_updated_at IS DISTINCT FROM OLD.location_updated_at)
     OR (NEW.location_captured_at IS NOT NULL AND NEW.location_captured_at IS DISTINCT FROM OLD.location_captured_at) THEN
    RAISE EXCEPTION 'Driver location can only be set through update_driver_location().'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_driver_location_columns ON public.drivers;
CREATE TRIGGER guard_driver_location_columns
BEFORE INSERT OR UPDATE ON public.drivers
FOR EACH ROW EXECUTE FUNCTION public.guard_driver_location_columns();
