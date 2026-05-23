# SkyRoute — Product Context

## What SkyRoute Is
SkyRoute is a B2C flight booking platform serving ~2M monthly active users. It aggregates live fare data from multiple Global Distribution Systems (GDS), presents a unified search experience, and handles the full booking funnel: search → cart → payment → e-ticket delivery.

## Core User Journey
1. User searches for flights (origin, destination, dates, passengers)
2. SkyRoute queries GDS APIs in parallel and ranks results
3. User selects a fare and adds to cart
4. Cart calculates total (base fare + taxes + ancillaries)
5. User pays; SkyRoute books via GDS and issues itinerary

## Technology Stack
- **Backend**: Node.js / Express
- **Auth**: JWT-based sessions (RS256)
- **External APIs**: Amadeus GDS, Sabre GDS (via axios)
- **Database**: PostgreSQL (bookings, users), Redis (sessions, fare cache)
- **CI/CD**: Jenkins pipelines
- **Issue tracking**: Jira (project key: SKY)

## Security Posture
- PCI-DSS scope: payment handled via Stripe tokenization (card data never touches SkyRoute servers)
- GDPR: EU passenger data stored in EU region only
- Dependency audit: automated on every PR via npm audit

## Key Business Rules
- Fares expire after 15 minutes in cart — must re-validate before payment
- Price displayed must match price charged (fare guarantee)
- Booking confirmation must be emailed within 30 seconds of payment
