-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "guest_service_fee" DOUBLE PRECISION;

-- AlterTable
ALTER TABLE "RentalBooking" ADD COLUMN     "guest_service_fee" DOUBLE PRECISION;

-- AlterTable
ALTER TABLE "Reservation" ADD COLUMN     "guest_service_fee" DOUBLE PRECISION;

-- AlterTable
ALTER TABLE "table_tab" ADD COLUMN     "guest_service_fee" DOUBLE PRECISION;
