'use strict';
/**
 * Neutral business-conversation templates for warm-up emails (spintax supported).
 * {{first}} = recipient first name (or "there"), {{me}} = sender first name.
 */
const SUBJECTS = [
  '{Quick|Short} question about {next week|Thursday|the plan}',
  '{Notes|Follow-up} from {our call|today|the meeting}',
  '{Re:|} {Schedule|Timeline} for {Q1|the project|the rollout}',
  '{Thanks|Thank you} for {the update|sending this over|your help}',
  '{Checking in|Catching up} on {the draft|the proposal|the doc}',
  '{Agenda|Topics} for {our sync|Monday|the next call}',
  '{Lunch|Coffee} {next week|sometime soon}?',
  '{Feedback|Thoughts} on the {latest version|new layout|draft}',
  '{Document|File} {you asked for|we discussed}',
  '{Small|Quick} update on {the numbers|the report|progress}',
];

const BODIES = [
  '{Hi|Hello|Hey} {{first}},\n\n{Hope your week is going well|Hope you are doing well|Hope all is good on your side}. {I had a look at|I went through|I reviewed} the {draft|notes|plan} and {it looks good|everything seems fine|I only have a couple of small comments}.\n\n{Could we|Can we|Would it work to} {sync|catch up|talk} {on Thursday|early next week|later this week}?\n\n{Thanks|Best|Cheers},\n{{me}}',
  '{Hi|Hello} {{first}},\n\n{Thanks for|Appreciate} {sending the update|the quick turnaround|your help yesterday}. {I will|I\'ll} {review it tonight|share it with the team|get back to you by Friday}.\n\n{Let me know|Tell me} if {anything changes|you need anything else from me}.\n\n{Best regards|Thanks|Best},\n{{me}}',
  '{Hey|Hi} {{first}},\n\n{Just a quick note|A short note} — {the meeting|our call} {moved to|is now at} {2pm|3pm|10am} {tomorrow|on Wednesday}. {Same link as before|I will send a new invite}.\n\n{See you then|Talk soon}!\n{{me}}',
  '{Hello|Hi} {{first}},\n\n{I put together|Here are} {a few ideas|some notes|the main points} for {next quarter|the project|our plan}:\n\n- {Simplify the onboarding|Update the timeline|Review the budget}\n- {Check in with the team|Prepare the summary|Finalize the doc}\n\n{What do you think|Any thoughts}?\n\n{Thanks|Cheers},\n{{me}}',
  '{Hi|Hey} {{first}},\n\n{Are you free|Do you have time|Would you be up} for {a coffee|lunch|a quick chat} {next week|on Friday|sometime soon}? {Would be great to catch up|It has been a while}.\n\n{Best|Cheers},\n{{me}}',
];

const REPLIES = [
  '{Thanks|Thank you} {{first}}, {sounds good|that works for me|perfect}. {Talk soon|See you then|Speak soon}.\n\n{{me}}',
  '{Hi|Hey} {{first}},\n\n{Got it|Noted|Great}, {thanks for the update|appreciate it}. {I will take a look|I\'ll get back to you shortly}.\n\n{Best|Cheers},\n{{me}}',
  '{Thanks|Thank you} — {that helps a lot|very helpful|all clear}. {Have a great day|Have a good one}!\n\n{{me}}',
  '{Sure|Of course}, {Thursday works|next week is fine|happy to}. {I\'ll send an invite|Let me know a time}.\n\n{{me}}',
];

module.exports = { SUBJECTS, BODIES, REPLIES };
