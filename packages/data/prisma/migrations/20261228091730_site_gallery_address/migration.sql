-- AlterTable
ALTER TABLE "Site" ADD COLUMN     "address_city" TEXT,
ADD COLUMN     "address_country" TEXT,
ADD COLUMN     "address_postal_code" TEXT,
ADD COLUMN     "address_street" TEXT;

-- CreateTable
CREATE TABLE "site_image" (
    "id" TEXT NOT NULL,
    "site_id" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "position" INTEGER NOT NULL DEFAULT 0,
    "alt" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "site_image_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "site_image_site_id_position_idx" ON "site_image"("site_id", "position");

-- AddForeignKey
ALTER TABLE "site_image" ADD CONSTRAINT "site_image_site_id_fkey" FOREIGN KEY ("site_id") REFERENCES "Site"("id") ON DELETE CASCADE ON UPDATE CASCADE;
