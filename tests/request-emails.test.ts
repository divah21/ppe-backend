import { describe, expect, it } from 'vitest';
import { employeeOf } from '../src/modules/requests/notify';

describe('who a request email is for', () => {
  it('names the department store on a bulk request', () => {
    expect(employeeOf({ kind: 'DEPARTMENT', department: { name: 'PROCESSING' } })).toEqual({
      firstName: 'PROCESSING',
      lastName: 'store',
      worksNumber: 'Department stock',
      email: null,
      section: 'N/A',
      department: 'PROCESSING',
    });
  });

  it('names the visitor on a visitor request', () => {
    expect(
      employeeOf({ kind: 'INDIVIDUAL', visitorName: 'Tendai Moyo', department: { name: 'PROCESSING' }, section: { name: 'CRUSHING' } })
    ).toMatchObject({ firstName: 'Tendai Moyo', lastName: '(visitor)', worksNumber: 'Visitor', section: 'CRUSHING', department: 'PROCESSING' });
  });

  it('keeps the employee details on an employee request', () => {
    const r = { targetEmployee: { firstName: 'Admire', lastName: 'Zhou', worksNumber: 'PPM-10255', email: null, section: { name: 'CRUSHING', department: { name: 'PROCESSING' } } } };
    expect(employeeOf(r)).toMatchObject({ firstName: 'Admire', lastName: 'Zhou', worksNumber: 'PPM-10255', section: 'CRUSHING', department: 'PROCESSING' });
  });
});
