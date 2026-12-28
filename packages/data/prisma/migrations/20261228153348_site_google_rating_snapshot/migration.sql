-- AlterTable
ALTER TABLE "Site" ADD COLUMN     "google_rating" DOUBLE PRECISION,
ADD COLUMN     "google_rating_count" INTEGER,
ADD COLUMN     "google_rating_fetched_at" TIMESTAMP(3),
ADD COLUMN     "google_rating_place_id" TEXT;
