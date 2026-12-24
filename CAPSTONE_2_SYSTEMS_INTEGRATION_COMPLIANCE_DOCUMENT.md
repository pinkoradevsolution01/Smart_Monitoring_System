# Capstone 2 Systems Integration and Architecture Compliance Document

**Project Title:** Smart Monitoring System: Cloud-Integrated Retail Operations and Analytics Platform  
**Course:** IT-PRE2: Systems Integration and Architecture 2  
**Prepared by:** ______________________________  
**Date Submitted:** ______________________________

> **Screenshot instruction:** This document intentionally contains no embedded screenshots. Insert your own clear, annotated screenshots only in the marked locations in Section 5. Do not expose API keys, passwords, JWTs, email addresses of customers, database credentials, or personally identifiable information in any submitted image.

---

## 1. Project Overview and Capstone 2 Integration Context

### 1.1 Project Title

**Smart Monitoring System: Cloud-Integrated Retail Operations and Analytics Platform**

### 1.2 System Abstract / Summary

Smart Monitoring System is a retail operations platform designed to support small and medium retail businesses. Its primary purpose is to centralize operational activities such as owner onboarding, subscription activation, product and inventory management, point-of-sale transactions, customer and loyalty management, supplier purchase orders, sales and financial reporting, and guided business alerts.

The system is delivered through a Flutter application for Android and Windows operations, a Node.js/Express backend API, and a separate Smart Analytics web application. The Flutter application is used for daily business operations, while Smart Analytics presents the same authorized business data through a browser-based analytics interface. The backend is the only authority for production business data and access control. Smart Analytics does not connect directly to MySQL and does not create separate user accounts or independently select a business identifier.

The project also includes SmartPlus, a guided business-insight component. SmartPlus provides rule-based alerts and optional AI-assisted chat. It is designed to present recommendations, supporting records, and suggested next steps without automatically changing business records, payments, inventory, or supplier orders.

### 1.3 Scope of the System

The system supports the following business workflows:

- Secure owner, administrator, cashier, and developer access.
- Google-based sign-in and session management.
- Subscription activation, renewal, cancellation, revocation, and system-lock handling.
- Product, stock, supplier, purchase-order, delivery, restock, damage-report, and inventory-movement management.
- POS sales, payment recording, discounts, receipts, and stock deduction.
- Customer profiles, loyalty points, and purchase history.
- Sales, financial, and business reports.
- SmartPlus in-app and email notifications for important operational conditions.
- Smart Analytics dashboards, filters, tables, exports, and tenant-scoped reporting.

### 1.4 Core Subsystems and Integration Touchpoints

| Component | Main Role | Integration Method |
| --- | --- | --- |
| Flutter Smart Monitoring application | Daily mobile and Windows retail operations | HTTPS REST API; local SQLite cache for offline/resilient workflows |
| Node.js / Express backend | Central business rules, authentication, tenant enforcement, synchronization, reporting, notifications, and API endpoints | REST/JSON over HTTPS; MySQL queries; third-party HTTPS APIs |
| MySQL database | Authoritative cloud data store for users, businesses, products, sales, customers, subscriptions, suppliers, and reports | Private database connection from backend only |
| Local SQLite database | Device-side operational cache and queued changes for the Flutter application | Local database operations and backend synchronization |
| Smart Analytics React/Vite application | Browser-based analytics dashboard and reporting interface | HTTPS REST API to Smart Monitoring backend only |
| Google OAuth | User identity verification for Google sign-in | OAuth 2.0 authorization flow |
| Resend | Transactional email delivery for activation, SmartPlus, and operational notices | Resend HTTPS API called by the backend |
| Gemini API (optional SmartPlus capability) | AI-assisted SmartPlus chat responses | Backend-to-provider HTTPS API only; no client API key exposure |
| Caddy and PM2 | HTTPS reverse proxy and backend process management | Caddy proxies requests to Express; PM2 supervises Node.js process |
| DigitalOcean Droplet | Production server hosting for backend and database services | Cloud virtual machine hosting |
| Vercel | Deployment hosting for Smart Analytics frontend | Static frontend hosting connected to the protected backend API |
| GitHub | Source-code repository and deployment source | Git-based version control and deployment workflow |

---

## 2. Systems Integration Techniques and Methodologies

### 2.1 RESTful API Integration

The primary integration technique is **RESTful API integration**. The Flutter application and Smart Analytics frontend exchange JSON data with the Node.js/Express backend using HTTPS endpoints. This technique is used for authentication, business setup, products, stock, sales, customers, suppliers, purchase orders, financial reports, SmartPlus insights, notifications, and analytics data.

REST was selected because it is lightweight, platform independent, suitable for Flutter and web clients, and straightforward to test with tools such as a browser, cURL, or Postman. It also supports clear endpoint boundaries and keeps business rules in one controlled backend rather than duplicating them across mobile and web clients.

### 2.2 Point-to-Point Third-Party Service Integration

The system uses controlled **point-to-point HTTPS integrations** for external services:

- Google OAuth is used for sign-in and identity verification.
- Resend is used for activation and SmartPlus email delivery.
- Gemini may be used by SmartPlus for optional AI-assisted chat responses.

Each integration is initiated by the backend. Third-party secrets, including API keys and OAuth secrets, are stored in backend environment configuration and are never included in the Flutter application or Smart Analytics frontend.

### 2.3 Database Integration and Synchronization

The system uses **database integration with controlled synchronization**. MySQL is the authoritative production database. The Flutter application can maintain a local SQLite cache so that workflows can remain responsive and pending changes can be retried when connectivity is restored.

Synchronization sends authenticated, tenant-scoped records between the local device and backend. Records are protected using identifiers, update timestamps, validation, retry handling, and conflict detection. The design objective is to avoid duplicate products, customers, purchase-order items, inventory movements, and sales when a device retries a request.

### 2.4 Modular Monolith Architecture

The backend is a **modular monolith**, not a full microservices architecture. It is organized into focused route and service modules, such as authentication, business setup, synchronization, analytics, SmartPlus, reporting, and notification services. They run in one Node.js deployment and share the same MySQL authority.

This design was chosen because it is easier to deploy, test, secure, and operate for the current capstone scale. A separate enterprise service bus (ESB), SOAP web service layer, or independently deployed microservice fleet would add operational complexity without a proportional benefit at this stage. The modular boundaries still allow selected services to be extracted later if transaction volume or team size requires it.

### 2.5 Event-Driven / Scheduled Integration

Some functions are triggered by business events or scheduled checks. For example, a completed synchronization can trigger SmartPlus evaluation, while a backend scheduler can evaluate supplier delivery conditions and email eligibility at configured intervals. This approach prevents the mobile user interface from carrying all background monitoring responsibility.

---

## 3. Cloud Integration and Architecture

### 3.1 Cloud Integration

The production architecture uses cloud services to make the system available across authorized devices:

| Cloud Service | Use in the Project | Integration Benefit |
| --- | --- | --- |
| DigitalOcean Droplet | Hosts the Express backend and production MySQL environment | Provides a central, reachable server for authenticated API and data access |
| Caddy | Terminates HTTPS and reverse-proxies API traffic to the backend | Provides encrypted public access to the API domain |
| PM2 | Keeps the backend process running and supports restart/recovery | Improves backend process availability |
| Vercel | Hosts Smart Analytics web frontend | Delivers the browser analytics application without exposing database credentials |
| Google OAuth | Provides Google account authentication | Avoids handling a Google password directly in the application |
| Resend | Sends professional transactional emails | Supports activation, SmartPlus alerts, and task-completion messages |
| Gemini API (optional) | Supports AI-assisted SmartPlus responses | Adds conversational assistance while retaining backend control of requests |

### 3.2 Authority and Tenant Boundary

Smart Monitoring System is the single backend and database authority. Smart Analytics is a separate React/Vercel frontend only. It must not:

- connect directly to MySQL;
- store backend secrets;
- create a duplicate user directory; or
- choose a `businessId` itself.

All protected requests are sent to the Smart Monitoring API. The backend verifies the user session and derives the effective business identifier from the verified token, then queries records only for that business. This design protects one store's information from another store.

### 3.3 Microservices Statement and Trade-Off

The current project does not use independently deployed microservices. Instead, it uses one deployable Express backend with modular route and service layers. This is appropriate for a capstone system because it reduces deployment cost, avoids distributed transaction complexity, and keeps authorization and tenant rules consistent. If future scale requires it, notification processing, AI processing, and analytics aggregation can be separated into services while retaining the existing API contract.

### 3.4 Architecture Summary

```text
Flutter Operations App ──HTTPS/JSON──> Smart Monitoring Express API ──> MySQL
       │                                      │
       │                                      ├──> Google OAuth
       │                                      ├──> Resend Email API
       │                                      └──> Gemini API (optional)
       │
       └── local SQLite cache / retry queue

Smart Analytics (Vercel React Frontend) ──HTTPS/JSON──> Smart Monitoring Express API
```

---

## 4. Execution and Implementation of Integration

### 4.1 Google Authentication and Business Initialization Flow

1. The user selects Google sign-in in the Flutter application or Smart Analytics login page.
2. Google authenticates the account through OAuth 2.0.
3. The backend validates the returned Google identity information.
4. The backend identifies the corresponding user, role, and active business record.
5. The backend issues a short-lived authenticated session token containing the necessary identity and role claims.
6. The client calls protected business endpoints using that token.
7. The backend confirms that the user and business are active before returning data.
8. If the subscription is revoked, cancelled, inactive, or expired, the backend rejects protected access and the client displays the system-lock or renewal experience.

### 4.2 Operational Data Synchronization Flow

1. A user creates or changes an operational record, such as a product, sale, customer, supplier, purchase order, or stock movement.
2. The Flutter app validates the entry and saves it locally when appropriate.
3. The app sends an authenticated synchronization payload to the backend over HTTPS.
4. The backend validates the JWT, role policy, subscription state, and derived business identifier.
5. The backend validates required fields, prevents unsafe cross-business access, and writes valid records to MySQL.
6. The backend responds with success, a safe error reason, or conflict information.
7. The app records the last synchronization time and queues failed changes for retry with backoff instead of losing them.
8. Authorized clients can restore the latest business records from the backend.

### 4.3 POS and Inventory Data Flow

1. A cashier selects or scans a product in the POS interface.
2. The system checks the available stock and price for the current business.
3. On payment confirmation, the system creates a completed sale and its sale items.
4. The inventory quantity is reduced and an inventory movement is recorded with the sale reference.
5. The resulting transaction is synchronized to the backend and becomes available to reporting and analytics.
6. The backend and reports use the same tenant-scoped records, so dashboard totals and analytics are based on the authorized business data.

### 4.4 Smart Analytics Data Flow

1. An authorized owner, administrator, or manager signs in through the Smart Analytics web application.
2. Smart Analytics receives the authorized session from the Smart Monitoring authentication flow.
3. The frontend requests sales, inventory, customer, supplier, and operational analytics from the Smart Monitoring API.
4. The backend verifies the token and derives the business identifier from it.
5. The backend returns only that business's permitted data.
6. Smart Analytics formats the returned records into KPI cards, charts, tables, filters, and CSV exports.

### 4.5 SmartPlus and Notification Flow

1. Operational changes or scheduled checks provide current business records to SmartPlus rules.
2. SmartPlus identifies conditions such as low stock, supplier delivery due/overdue, missing restock records, customer loyalty reminders, or unusual operational conditions.
3. The system records the evidence, source records, date range, priority, and suggested next step.
4. The owner receives the item in the in-app SmartPlus inbox and, where enabled, in a Resend email notification or digest.
5. SmartPlus recommendations require owner review. It must not automatically change stock, payments, discounts, supplier orders, or customer records.
6. If an owner completes a guided task, the system records the completion and can notify the owner in-app and by email.

### 4.6 Security Controls

The integration design uses the following security controls:

- HTTPS for client-to-backend and backend-to-provider communication.
- JWT verification for signature, expiration, issuer, and audience where configured.
- Role-based access control for owner, administrator, cashier, developer, and analytics access.
- Tenant isolation by deriving `businessId` from the verified session rather than accepting it from the client as an authority.
- Backend-side checks that the database user and business are active.
- CORS allow-list configuration for approved frontend origins.
- API keys and service credentials held only in backend environment variables.
- Safe user-facing error messages that distinguish offline, expired session, inactive subscription, unauthorized access, and server availability where possible.
- Audit logging for critical changes such as prices, stock, users, expenses, activation codes, and settings.

### 4.7 Error Handling, Monitoring, and Performance

The system uses backend health endpoints, PM2 process status, structured error logging, synchronization status, last-synced indicators, and retry queues to support diagnosis. Synchronization failures should be retried with exponential backoff and should not silently overwrite cloud records. Slow queries, failed email deliveries, rejected CORS origins, and API failures should be logged for the developer to review.

For performance, the frontend uses filtered and scrollable data tables, while the backend limits each request to the authenticated tenant. Larger sync payloads should be batched, validated, and retried safely rather than sent as one excessively large request.

---

## 5. Visual Proof and System Justification (Screenshot Placement Notes)

> **Use this section as the exact placement guide.** Add one clear screenshot below each placeholder, then retain the provided figure caption and explanation. Blur or crop private information before submission.

### Figure 1 — Flutter Operations Application

**[INSERT SCREENSHOT HERE: Owner dashboard or role dashboard in Smart Monitoring System]**

**Caption:** Figure 1. Smart Monitoring System Flutter operations application dashboard.  
**Description:** Demonstrates the integrated operational interface where the authorized business user can access sales, inventory, customers, suppliers, reports, and SmartPlus functions.

### Figure 2 — Protected Backend Health Endpoint

**[INSERT SCREENSHOT HERE: Terminal, browser, or Postman/cURL response for `https://api.smartmonitoringsystem.store/api/health`]**

**Caption:** Figure 2. Smart Monitoring backend health check over HTTPS.  
**Description:** Demonstrates that the deployed Express API is reachable through the secured API domain and can provide a health response.

### Figure 3 — MySQL Database Schema

**[INSERT SCREENSHOT HERE: MySQL table/schema view showing relevant tables such as businesses, users, products, sales, or purchase_orders]**

**Caption:** Figure 3. MySQL database schema used as the authoritative business data store.  
**Description:** Demonstrates the centralized database integration supporting user, business, inventory, sales, customer, and supplier records.

### Figure 4 — Google OAuth Sign-In

**[INSERT SCREENSHOT HERE: Google sign-in screen or successful sign-in result; hide account tokens]**

**Caption:** Figure 4. Google OAuth authentication integration.  
**Description:** Demonstrates the Google-based authentication flow used to verify the user before the backend creates an authorized session.

### Figure 5 — Smart Analytics Login or Dashboard

**[INSERT SCREENSHOT HERE: Smart Analytics browser login screen or authenticated dashboard]**

**Caption:** Figure 5. Smart Analytics web frontend integrated with Smart Monitoring API.  
**Description:** Demonstrates that analytics is presented through a separate web frontend while business data remains controlled by the Smart Monitoring backend.

### Figure 6 — Sales / Inventory Data in Analytics

**[INSERT SCREENSHOT HERE: Smart Analytics sales, inventory, customer, or supplier table with filters]**

**Caption:** Figure 6. Tenant-scoped analytics data returned from the Smart Monitoring API.  
**Description:** Demonstrates operational records being transformed into browser-based reporting and analytical views.

### Figure 7 — Supplier or Purchase-Order Workflow

**[INSERT SCREENSHOT HERE: Supplier management, purchase order, receiving, or restock screen]**

**Caption:** Figure 7. Supplier and inventory integration workflow.  
**Description:** Demonstrates how a supplier order or delivery leads to a restock/inventory record within the same business system.

### Figure 8 — POS Transaction and Stock Movement

**[INSERT SCREENSHOT HERE: Completed POS sale and/or inventory movement history]**

**Caption:** Figure 8. POS-to-inventory integration.  
**Description:** Demonstrates that a completed sale creates a transaction record and corresponding stock movement for reporting and inventory accuracy.

### Figure 9 — Resend / SmartPlus Notification Output

**[INSERT SCREENSHOT HERE: Professional SmartPlus email or in-app SmartPlus notification]**

**Caption:** Figure 9. SmartPlus notification and Resend email integration.  
**Description:** Demonstrates automated operational notification delivery based on business records, while preserving owner review before action.

### Figure 10 — Cloud Hosting or Deployment Evidence

**[INSERT SCREENSHOT HERE: DigitalOcean droplet, Vercel project, or PM2/Caddy deployment status; hide secrets and IPs where appropriate]**

**Caption:** Figure 10. Cloud deployment infrastructure supporting the integrated system.  
**Description:** Demonstrates the cloud hosting touchpoints for the backend/API, database environment, and Smart Analytics frontend deployment.

---

## Conclusion

The Smart Monitoring System demonstrates systems integration through a centralized API and database architecture connecting Flutter operations clients, a React analytics frontend, MySQL data storage, cloud hosting, Google OAuth, transactional email, and optional AI-assisted SmartPlus chat. The architecture intentionally keeps the backend as the sole authority for authentication, business ownership, subscriptions, and business records. This reduces duplication, strengthens tenant isolation, and provides a practical integration design appropriate for the project scope.

