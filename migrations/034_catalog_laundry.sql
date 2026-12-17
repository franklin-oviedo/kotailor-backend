ALTER TYPE catalog_category ADD VALUE 'laundry';

ALTER TABLE garment_catalog ADD CONSTRAINT laundry_without_measurements
  CHECK (category::text <> 'laundry' OR cardinality(measurement_garments) = 0);
