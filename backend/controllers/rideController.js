const Ride = require('../models/Ride');
const User = require('../models/User');

// ============================================================
// 🧠 ROUTE-AWARE MATCHING: Helper Functions
// ============================================================

/**
 * Approximate distance between two [lng, lat] coordinates in km.
 * Uses flat-earth approximation with latitude-corrected longitude scaling.
 * Accurate enough for short-range ride-sharing (< 50 km).
 *
 * @param {number[]} coord1 - [lng, lat]
 * @param {number[]} coord2 - [lng, lat]
 * @returns {number} distance in km
 */
const getDistanceKm = (coord1, coord2) => {
    if (!coord1 || !coord2) return 999;
    const dLng = coord1[0] - coord2[0];
    const dLat = coord1[1] - coord2[1];
    // Correct for longitude shrinking near the poles
    const avgLat = (coord1[1] + coord2[1]) / 2;
    const lngScale = Math.cos(avgLat * Math.PI / 180);
    return Math.sqrt((dLng * lngScale) ** 2 + dLat ** 2) * 111;
};

/**
 * Step 1 & 2: Direction Similarity Check via Dot Product
 *
 * Computes direction vectors for driver and passenger routes,
 * then checks if they point in the same general direction.
 *
 *   Driver vector:    D = driverDestination − driverLocation
 *   Passenger vector: P = passengerDestination − passengerPickup
 *   dot(D, P) > 0  →  same direction ✅
 *   dot(D, P) ≤ 0  →  opposite / perpendicular ❌
 *
 * All coordinates are [lng, lat] (GeoJSON order).
 *
 * @param {number[]} driverStart     - Driver current location [lng, lat]
 * @param {number[]} driverEnd       - Driver destination [lng, lat]
 * @param {number[]} passengerPickup - Passenger pickup [lng, lat]
 * @param {number[]} passengerDest   - Passenger destination [lng, lat]
 * @returns {{ aligned: boolean, dotProduct: number }}
 */
const checkDirectionAlignment = (driverStart, driverEnd, passengerPickup, passengerDest) => {
    // Driver route vector: D = driverEnd − driverStart
    const Dx = driverEnd[0] - driverStart[0];
    const Dy = driverEnd[1] - driverStart[1];

    // Passenger route vector: P = passengerDest − passengerPickup
    const Px = passengerDest[0] - passengerPickup[0];
    const Py = passengerDest[1] - passengerPickup[1];

    // Dot product: D · P = Dx*Px + Dy*Py
    const dotProduct = Dx * Px + Dy * Py;

    return {
        aligned: dotProduct > 0,   // same general direction
        dotProduct                  // raw value for logging
    };
};

/**
 * Step 3: Route Deviation Check — Perpendicular distance from passenger
 * pickup to the driver's route line segment.
 *
 * Projects the pickup point onto the line segment (driverStart → driverEnd)
 * and returns the shortest distance from the pickup to the segment.
 *
 * @param {number[]} pickup    - Passenger pickup [lng, lat]
 * @param {number[]} lineStart - Driver current location [lng, lat]
 * @param {number[]} lineEnd   - Driver destination [lng, lat]
 * @returns {number} perpendicular distance in km
 */
const getPerpendicularDistanceKm = (pickup, lineStart, lineEnd) => {
    // Scale lng by cos(avgLat) so we work in approximate km-proportional units
    const avgLat = (lineStart[1] + lineEnd[1] + pickup[1]) / 3;
    const lngScale = Math.cos(avgLat * Math.PI / 180);

    // Translate everything relative to lineStart, scaled
    const px = (pickup[0]  - lineStart[0]) * lngScale;
    const py =  pickup[1]  - lineStart[1];
    const lx = (lineEnd[0] - lineStart[0]) * lngScale;
    const ly =  lineEnd[1] - lineStart[1];

    const lineLenSq = lx * lx + ly * ly;

    if (lineLenSq === 0) {
        // Driver start == end → just measure straight-line distance
        return Math.sqrt(px * px + py * py) * 111;
    }

    // Parameter t: projection of pickup onto the line segment, clamped to [0,1]
    const t = Math.max(0, Math.min(1, (px * lx + py * ly) / lineLenSq));

    // Closest point on segment
    const closestX = t * lx;
    const closestY = t * ly;

    // Distance in degrees (scaled) → convert to km
    return Math.sqrt((px - closestX) ** 2 + (py - closestY) ** 2) * 111;
};

/**
 * Step 4: Combined eligibility check for a single driver.
 *
 * A driver is eligible if ALL conditions pass:
 *   1. Driver has valid location AND destination coordinates
 *   2. Direction vectors are aligned (dot product > 0)
 *   3. Passenger pickup is near the driver's route (perpendicular distance < threshold)
 *
 * Seat count and online status are already filtered in the DB query.
 *
 * @param {Object}   driver          - Driver document from MongoDB
 * @param {number[]} passengerPickup - [lng, lat]
 * @param {number[]} passengerDest   - [lng, lat]
 * @param {number}   maxDeviationKm  - Max perpendicular distance allowed (default 3 km)
 * @returns {{ eligible: boolean, reason: string, details: Object }}
 */
const isDriverEligible = (driver, passengerPickup, passengerDest, maxDeviationKm = 3) => {
    const driverStart = driver.location?.coordinates;
    const driverEnd   = driver.destination?.coordinates;

    // Guard: must have both coordinates set
    if (!driverStart || !driverEnd ||
        (driverStart[0] === 0 && driverStart[1] === 0) ||
        (driverEnd[0] === 0 && driverEnd[1] === 0)) {
        return { eligible: false, reason: 'Missing driver coordinates', details: {} };
    }

    // Check 1: Direction alignment (dot product)
    const { aligned, dotProduct } = checkDirectionAlignment(
        driverStart, driverEnd, passengerPickup, passengerDest
    );

    if (!aligned) {
        return {
            eligible: false,
            reason: 'Opposite direction',
            details: { dotProduct: dotProduct.toFixed(6) }
        };
    }

    // Check 2: Pickup proximity to driver route line
    const deviationKm = getPerpendicularDistanceKm(passengerPickup, driverStart, driverEnd);

    if (deviationKm > maxDeviationKm) {
        return {
            eligible: false,
            reason: `Pickup too far from route (${deviationKm.toFixed(2)} km > ${maxDeviationKm} km)`,
            details: { dotProduct: dotProduct.toFixed(6), deviationKm: deviationKm.toFixed(2) }
        };
    }

    return {
        eligible: true,
        reason: 'Route aligned & pickup nearby',
        details: { dotProduct: dotProduct.toFixed(6), deviationKm: deviationKm.toFixed(2) }
    };
};

// ============================================================
// 🚗 RIDE CONTROLLER
// ============================================================

const rideController = {
    requestRide: async (req, res) => {
        try {
            const io = req.app.get("io");
            const { pickup, destination, fare, passengers } = req.body;
            const passenger = req.user;

            console.log("Incoming request:", req.body);
            console.log("User:", passenger);

            // ✅ CREATE RIDE
            const requestedPassengers = passengers || 1;
            const ride = new Ride({
                passengerId: passenger._id,
                passenger: {
                    name: passenger.name,
                    phone: passenger.phone
                },
                pickup,
                destination,
                fare: fare || 0,
                passengers: requestedPassengers,
                status: "pending"
            });

            await ride.save();

            console.log("Ride created:", ride);

            // ✅ FIND ONLINE DRIVERS WITH ENOUGH SEATS (DB-level filter)
            const drivers = await User.find({
                role: "driver",
                isOnline: true,
                availableSeats: { $gte: requestedPassengers }
            });

            console.log(`📊 Drivers online with ≥${requestedPassengers} seats: ${drivers.length}`);

            // ✅ ROUTE-AWARE FILTERING (application-level)
            // Only keep drivers whose route aligns with the passenger's trip
            const MAX_DEVIATION_KM = 5; // Configurable: max pickup distance from driver route

            const eligibleDrivers = [];

            drivers.forEach(driver => {
                const result = isDriverEligible(driver, pickup, destination, MAX_DEVIATION_KM);

                console.log(
                    `  🚗 ${driver.name}: ${result.eligible ? '✅ ELIGIBLE' : '❌ FILTERED'} ` +
                    `| ${result.reason} | dot=${result.details.dotProduct || 'N/A'} | ` +
                    `deviation=${result.details.deviationKm || 'N/A'} km`
                );

                if (result.eligible) {
                    eligibleDrivers.push(driver);
                }
            });

            console.log(`📊 Eligible drivers after route filter: ${eligibleDrivers.length}/${drivers.length}`);

            // If no route-aligned drivers exist, let the passenger know
            if (eligibleDrivers.length === 0) {
                return res.status(200).json({
                    success: false,
                    message: "No drivers available on this route. Try again shortly.",
                });
            }

            // ✅ EMIT RIDE REQUEST TO ELIGIBLE DRIVERS ONLY
            eligibleDrivers.forEach((driver) => {
                if (driver.socketId) {
                    console.log(`🚀 Emitting to on-route driver ${driver.name} | Socket: ${driver.socketId}`);
                    io.to(driver.socketId).emit("new-ride", ride);
                } else if (driver._id) {
                    // Fallback: emit to the user's room if socketId wasn't persisted
                    console.log(`🚀 Emitting to room: ${driver._id.toString()}`);
                    io.to(driver._id.toString()).emit("new-ride", ride);
                }
            });

            res.json({ success: true, ride });

        } catch (err) {
            console.error("REQUEST RIDE ERROR:", err);
            res.status(500).json({ msg: "Server error" });
        }
    },


    rejectRide: async (req, res) => {
        const io = req.app.get("io");
        const { rideId } = req.body;
        try {
            const ride = await Ride.findById(rideId);
            if (!ride) return res.status(404).json({ message: 'Ride not found' });

            ride.status = 'rejected';
            await ride.save();

            io.to(ride.passengerId.toString()).emit('rideRejected', { rideId: ride._id });

            res.status(200).json({ message: 'Ride rejected' });
        } catch (error) {
            console.error('Reject failed:', error);
            res.status(500).json({ message: 'Reject failed', error: error.message });
        }
    },

    startRide: async (req, res) => {
        const io = req.app.get("io");
        const { rideId } = req.body;
        try {
            const ride = await Ride.findById(rideId);
            if (!ride) return res.status(404).json({ message: 'Ride not found' });

            ride.status = 'ongoing';
            await ride.save();

            io.to(ride.passengerId.toString()).emit('rideStatusUpdated', { rideId: ride._id, status: 'ongoing' });
            io.to(ride.passengerId.toString()).emit('rideStarted', { rideId: ride._id, ride });

            res.status(200).json({ message: 'Ride started', ride });
        } catch (error) {
            console.error('Start trip error:', error);
            res.status(500).json({ message: 'Failed to start trip', error: error.message });
        }
    },

    updateRideStatus: async (req, res) => {
        const io = req.app.get("io");
        const { rideId, status } = req.body;
        try {
            const ride = await Ride.findById(rideId);
            if (!ride) return res.status(404).json({ message: 'Ride not found' });

            ride.status = status;
            await ride.save();

            if (status === 'completed') {
                const driver = await User.findById(ride.driverId);
                if (driver) {
                    driver.currentPassengers -= ride.passengers;
                    driver.availableSeats += ride.passengers;
                    if (driver.currentPassengers < 0) driver.currentPassengers = 0;
                    await driver.save();
                }
                io.to(ride.passengerId.toString()).emit('rideCompleted', { 
                    rideId: ride._id,
                    ride: ride
                });
            } else {
                io.to(ride.passengerId.toString()).emit('rideStatusUpdated', { rideId: ride._id, status });
            }

            res.status(200).json({ message: `Ride status updated to ${status}` });
        } catch (error) {
            res.status(500).json({ message: 'Error updating ride status', error: error.message });
        }
    },

    getNearbyDrivers: async (req, res) => {
        try {
            const drivers = await User.find({
                role: "driver",
                isOnline: true,
                availableSeats: { $gt: 0 }
            });

            res.json(drivers);
        } catch (error) {
            console.error("NEARBY ERROR:", error);
            res.status(500).json({ msg: "Error fetching drivers" });
        }
    },
    
    
    goOnline: async (req, res) => {
        try {
            const { location, destination, availableSeats } = req.body;

            await User.findByIdAndUpdate(req.user.id, {
                isOnline: true,
                location: {
                    type: "Point",
                    coordinates: [location.lng, location.lat]
                },
                destination: destination
                    ? {
                        type: "Point",
                        coordinates: [destination.lng, destination.lat]
                      }
                    : undefined,
                availableSeats: availableSeats || 4
            }, { returnDocument: "after" });

            res.json({ success: true });

        } catch (error) {
            console.error("ONLINE ERROR:", error);
            res.status(500).json({ msg: "Failed to go online" });
        }
    },

    goOffline: async (req, res) => {
        const driverId = req.user.id;

        try {
            await User.findByIdAndUpdate(driverId, { isOnline: false });
            res.status(200).json({ message: 'You are now offline' });
        } catch (error) {
            res.status(500).json({ message: 'Failed to go offline', error: error.message });
        }
    }
};

module.exports = rideController;
