// Synthetic guest-endpoint HTML that mirrors the real card structure (checked against a live response, Nov 2026).

export function card({ id, title, company, location, posted = '5 minutes ago', datetime = '2026-11-24', urn = true, companyLink = true }) {
  return `
      <li>
      <div class="base-card relative w-full hover:no-underline focus:no-underline
        base-card--link
         base-search-card base-search-card--link job-search-card"${urn ? ` data-entity-urn="urn:li:jobPosting:${id}"` : ''} data-impression-id="jobs-search-result-0" data-column="1" data-row="1">
        <a class="base-card__full-link absolute top-0 right-0 bottom-0 left-0 p-0 z-[2] outline-offset-[4px]" href="https://www.linkedin.com/jobs/view/some-role-at-acme-1-800-${id}?position=1&amp;pageNum=0&amp;refId=abc%3D%3D" data-tracking-control-name="public_jobs_jserp-result_search-card">
          <span class="sr-only">
        ${title}
          </span>
        </a>
        <div class="search-entity-media"><img class="artdeco-entity-image" data-delayed-url="https://media.example/logo.png" alt></div>
        <div class="base-search-card__info">
          <h3 class="base-search-card__title">
        ${title}
          </h3>
            <h4 class="base-search-card__subtitle">
          ${companyLink ? `<a class="hidden-nested-link" href="https://www.linkedin.com/company/acme?trk=x">
            ${company}
          </a>` : company}
            </h4>
<!---->
            <div class="base-search-card__metadata">
          <span class="job-search-card__location">
            ${location}
          </span>
          <div class="job-posting-benefits text-sm"><icon class="job-posting-benefits__icon"></icon><span class="job-posting-benefits__text">Actively Hiring</span></div>
          <time class="job-search-card__listdate--new" datetime="${datetime}">
      ${posted}
          </time>
<!---->
            </div>
        </div>
      </div>
      </li>`;
}

export const SAMPLE_HTML = `<!DOCTYPE html>
${card({ id: '4100000001', title: 'Sales Operations Specialist', company: 'Acme &amp; Sons', location: 'Dubai, United Arab Emirates', posted: '4 minutes ago' })}
${card({ id: '4100000002', title: 'Senior Sales Manager', company: 'Globex', location: 'Abu Dhabi, United Arab Emirates', posted: 'Just now' })}
${card({ id: '4100000003', title: 'Sales Ops Intern', company: 'Initech', location: 'Dubai', posted: '9 minutes ago', urn: false, companyLink: false })}
${card({ id: '4100000001', title: 'Sales Operations Specialist', company: 'Acme &amp; Sons', location: 'Dubai, United Arab Emirates' })}
`;

export const CHALLENGE_HTML = `<html><head>
    <meta http-equiv="refresh" content="1;url=https://www.linkedin.com" />
    <script type="text/javascript">var x=1;</script></head><body></body></html>`;

// LinkedIn's full search page when nothing matches (structure seen live on 26 Nov 2026).
export const NO_RESULTS_PAGE = `<!DOCTYPE html><html><head><title>Sales Coordinator Jobs in Dubai | LinkedIn</title></head><body>
<main><section class="two-pane-serp-page__results core-section-container">
  <h1 class="core-section-container__main-title">We couldn’t find a match for <span class="no-results__main-title-keywords">Sales Coordinator jobs in Dubai</span></h1>
  <p class="no-results__subheading">Please make sure your keywords are spelled correctly</p>
  <ul class="two-pane-serp-page__results-list"></ul>
</section></main></body></html>`;
